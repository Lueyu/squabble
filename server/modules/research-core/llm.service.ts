import { VisibleTextTiming, consumeCompletionStream } from './model-stream';
import type { ModelStreamObserver } from './model-step.interface';
import type { Readable } from 'node:stream';
/**
 * LlmService — per-user OpenAI-compatible chat-completions client.
 *
 * Responsibilities:
 *  - Read each user's encrypted Settings credential, falling back to the
 *    server's legacy Doubao environment variables.
 *  - Expose four entry points: chatFast / chatSlow (free text) and
 *    chatFastJSON / chatSlowJSON (JSON output).
 *  - Apply exponential-backoff retries on network and transient HTTP errors.
 *  - Time out each call after 60s via AbortController.
 *  - For JSON calls, strip markdown code fences and attempt a regex brace-scan
 *    fallback when the first JSON.parse fails (LLMs occasionally wrap JSON in
 *    prose or emit trailing commas).
 *
 * Two model tiers:
 *  - fast (doubao-lite-4k by default): cheap, low-latency, good for simple tasks.
 *  - slow (doubao-pro-32k by default): higher quality, larger context; used for
 *    debate, critique, and rating aggregation.
 */
import { Injectable, Logger, Optional } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { ModuleRef } from '@nestjs/core';
import axios from 'axios';
import { SettingsService } from '../settings/settings.service';
import { normalizePublicLlmBaseUrl, publicHttpsAgent } from '../settings/settings-security';
import { LlmBudgetService } from '../llm-budget/llm-budget.service';
import type { ModelRoute } from '../../../shared/model-route.interface';
import type { LocalAgentsService } from '../local-agents/local-agents.service';
import { LocalAgentError } from '../local-agents/local-agents.types';
import { parseModelRoute } from '../settings/model-route.rules';
import { captureTelemetry, TelemetryCaptureService } from '../telemetry/telemetry-capture.service';
import type { TelemetrySpanRecord } from '../../../shared/telemetry.interface';

export interface LlmCallOptions {
  streamObserver?: ModelStreamObserver;
  signal?: AbortSignal;
  /** The actual completed dispatch, after a valid non-truncated response. Never selected configuration alone. */
  onExecuted?: (execution: { provider: string; model: string; identityVerified: boolean }) => void;
  route?: ModelRoute;
  connectionId?: string;
  taskId?: string;
  purpose?: string;
  maxOutputTokens?: number;
  /** Interactive rooms retain a failed turn rather than retrying a possibly billed request. */
  retryPolicy?: 'none' | 'transient';
  timeoutMs?: number;
  /** Checked before every paid attempt, including transport retries. */
  shouldContinue?: () => Promise<boolean>;
  /** Public task progress only; never raw private reasoning. */
  onProgress?: (message: string) => Promise<void>;
  /** Runs after a committed reservation, immediately before transport. Failure prevents transport and releases that reservation. */
  onDispatch?: () => Promise<void>;
  /** Private durable response receipt, before JSON validation; never a telemetry/progress payload. */
  onResponseReceived?: (response: { content: string; totalTokens: number; usageKnown?: boolean }) => Promise<void>;
  /** Explicit server-owned correlation; never inferred from arbitrary task identifiers. */
  telemetryContext?: { sessionId: string; revision: number; cycleId: string; memberId?: string; parentId?: string };
}

class ProviderHttpError extends Error {
  constructor(readonly status: number) {
    super(`LLM provider returned HTTP ${status}`);
  }
}

class ModelResponseError extends Error {
  constructor(readonly code: 'LLM_OUTPUT_LIMIT' | 'LLM_EMPTY_RESPONSE' | 'LLM_INVALID_JSON') {
    super(code);
  }
}

/** Use an explicit mode for models whose thinking behavior could exhaust a bounded response. */
function boundedDeepSeekMode(baseUrl: string, model: string) {
  // These documented IDs support an explicit mode switch. Do not guess the
  // capabilities of legacy aliases, custom gateways or similarly named hosts.
  if (!['deepseek-flash', 'deepseek-v4-pro', 'deepseek-v4-flash', 'deepseek-v4-flash-vision-exp'].includes(model)) return {};
  try {
    const url = new URL(baseUrl);
    if (url.protocol === 'https:' && url.hostname === 'api.deepseek.com') {
      return { thinking: { type: 'disabled' as const } };
    }
  } catch { /* Invalid server configuration is handled by the safe transport error. */ }
  return {};
}

/** A single chat-completion message in OpenAI-compatible format. */
export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

/** Shared with request packing so the injected instruction is included in the same budget estimate. */
export function jsonChatMessages(messages: readonly ChatMessage[]): ChatMessage[] {
  return [...messages.filter(message => message.role === 'system'), {
    role: 'system', content: '你必须严格按照用户要求的 JSON 格式输出，不要添加任何解释、说明或 markdown 格式。只输出合法的 JSON 字符串。',
  }, ...messages.filter(message => message.role !== 'system')];
}

/** The raw content + token usage returned by a chat call. */
interface ChatResponse {
  content: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  /** Native Agent usage may be unavailable; zero tokens must not imply known zero cost. */
  usageKnown?: boolean;
}

interface ProviderChatPayload {
  model?: string;
  choices?: Array<{ message?: { content?: string | null }; finish_reason?: string | null }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number }; completion_tokens_details?: { reasoning_tokens?: number };
    cache_read_input_tokens?: number };
}

@Injectable()
export class LlmService {
  private static readonly localQueues = new Map<string, Promise<void>>();
  private readonly logger = new Logger(LlmService.name);
  private readonly timeoutMs = 60_000;
  /** Number of retries after the initial attempt (so max total = 1 + 2 = 3). */
  private readonly maxRetries = 2;

  constructor(
    private readonly settings: SettingsService,
    private readonly budgets: LlmBudgetService,
    @Optional() private readonly moduleRef?: ModuleRef,
    @Optional() private readonly telemetry?: TelemetryCaptureService,
  ) {}

  private localAgents(): LocalAgentsService {
    try {
      // Keep research-tool dependencies out of module initialization.
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const token = (require('../local-agents/local-agents.service') as typeof import('../local-agents/local-agents.service')).LocalAgentsService;
      const agents = this.moduleRef?.get<LocalAgentsService>(token, { strict: false });
      if (agents) return agents;
    } catch { /* The local Agent module is optional in reduced test modules. */ }
    throw new Error('LOCAL_UNAVAILABLE');
  }

  private async routeFor(userId: string, route?: ModelRoute): Promise<ModelRoute> {
    if (route) return parseModelRoute(route);
    if (typeof this.settings.getDefaultModelRoute === 'function') return this.settings.getDefaultModelRoute(userId);
    if (typeof this.settings.getSettings === 'function') {
      return (await this.settings.getSettings(userId)).llm.engine === 'basic' ? { mode: 'basic' } : { mode: 'api' };
    }
    return { mode: 'api' };
  }

  async validateRoute(userId: string, route: ModelRoute): Promise<void> {
    const selected = parseModelRoute(route);
    if (selected.mode === 'local') return this.localAgents().validate(userId, selected.agentId, selected.agentSettings);
    if (selected.mode === 'api' && !await this.settings.getLlmConfig(userId)) throw new Error('No LLM API key configured');
  }

  async isLocalRouteBusy(userId: string, agentId: string): Promise<boolean> {
    const status = await this.localAgents().status(userId);
    return status.items.find(item => item.id === agentId)?.busy ?? true;
  }

  /** A broken saved key is still configured: callers must not silently downgrade it. */
  async isConfigured(userId: string, connectionId?: string, route?: ModelRoute): Promise<boolean> {
    if (connectionId) return Boolean(await this.settings.getLlmConfig(userId, connectionId));
    const selected = await this.routeFor(userId, route);
    if (selected.mode === 'local') {
      try { await this.localAgents().validate(userId, selected.agentId, selected.agentSettings); return true; }
      catch { return false; }
    }
    if (selected.mode === 'basic') return false;
    if (await this.settings.getLlmConfig(userId)) return true;
    // A saved but unreadable key still requires attention; do not treat it as
    // permission to silently switch an existing model workflow to Basic.
    return typeof this.settings.getSettings === 'function'
      && (await this.settings.getSettings(userId)).llm.needsReentry === true;
  }

  async validateConnectionIds(userId: string, ids: string[]): Promise<void> {
    for (const id of new Set(ids)) await this.settings.getLlmConfig(userId, id);
  }

  /** Respect explicit higher limits without changing saved settings. Unlimited billing still uses a finite context envelope. */
  async getInputLimit(userId: string): Promise<number> {
    const settings = await this.budgets.getSettings(userId);
    return settings.enabled ? settings.maxInputTokens : 6000;
  }

  /** Public execution metadata only; credentials never enter reports. */
  async getExecutionInfo(userId: string, route?: ModelRoute): Promise<{
    provider: string;
    modelFast: string;
    modelSlow: string;
  } | null> {
    const selected = await this.routeFor(userId, route);
    if (selected.mode === 'basic') return null;
    if (selected.mode === 'local') return { provider: 'local', modelFast: selected.agentSettings?.model || selected.agentId,
      modelSlow: selected.agentSettings?.model || selected.agentId };
    if (route) {
      const config = await this.settings.getLlmConfig(userId);
      if (!config) throw new Error('No LLM API key configured');
      return { provider: config.source, modelFast: config.fastModel, modelSlow: config.slowModel };
    }
    const { llm } = await this.settings.getSettings(userId);
    return { provider: llm.source, modelFast: llm.fastModel, modelSlow: llm.slowModel };
  }

  /** Free-text chat on the fast (cheap) model. */
  async chatFast(messages: ChatMessage[], userId: string, options?: LlmCallOptions): Promise<ChatResponse> {
    return this.chat(messages, 'fast', userId, options);
  }

  /** Free-text chat on the slow (pro) model. */
  async chatSlow(messages: ChatMessage[], userId: string, options?: LlmCallOptions): Promise<ChatResponse> {
    return this.chat(messages, 'slow', userId, options);
  }

  /** JSON-mode chat on the fast model; returns parsed object + token count. */
  async chatFastJSON(messages: ChatMessage[], userId: string, options?: LlmCallOptions): Promise<{ data: unknown; tokens: number; tokensKnown?: boolean }> {
    return this.chatJSON(messages, 'fast', userId, options);
  }

  /** JSON-mode chat on the slow model; returns parsed object + token count. */
  async chatSlowJSON(messages: ChatMessage[], userId: string, options?: LlmCallOptions): Promise<{ data: unknown; tokens: number; tokensKnown?: boolean }> {
    return this.chatJSON(messages, 'slow', userId, options);
  }

  /**
   * Core HTTP call with retry + timeout. Authentication and malformed-request
   * errors return immediately; transient failures retry with backoff.
   * Throws the last error if all attempts fail.
   */
  private async chat(
    messages: ChatMessage[],
    tier: 'fast' | 'slow',
    userId: string,
    options: LlmCallOptions = {},
  ): Promise<ChatResponse> {
    const route = options.connectionId ? { mode: 'api' as const } : await this.routeFor(userId, options.route);
    if (route.mode === 'basic') throw new Error('LLM_BASIC_ROUTE');
    if (route.mode === 'local') return this.chatLocal(messages, userId, route, options);
    const config = await this.settings.getLlmConfig(userId, options.connectionId);
    if (!config) throw new Error('No LLM API key configured');
    const baseUrl = config.source === 'user'
      ? await normalizePublicLlmBaseUrl(config.baseUrl)
      : config.baseUrl.replace(/\/+$/u, '');
    const model = tier === 'fast' ? config.fastModel : config.slowModel;

    // All retries share a task id, but every attempted HTTP request has its own reservation.
    const taskId = options.taskId ?? randomUUID();
    const callId = `call:${randomUUID()}`;
    const callStartedAt = new Date().toISOString();
    const correlation = options.telemetryContext;
    const runId = correlation ? `research:${correlation.sessionId}:${correlation.revision}:${correlation.cycleId}` : `model:${callId}`;
    const callSpan: TelemetrySpanRecord = { id: callId, parentId: correlation?.parentId ?? null, runId, sourceId: taskId,
      sessionId: correlation?.sessionId ?? null, revision: correlation?.revision ?? null,
      kind: 'task', name: 'model-call', title: 'Model call', scene: 'analysis', status: 'running',
      agentId: correlation?.memberId ?? null, agentName: null, provider: new URL(baseUrl).origin, model: null, executionMode: 'api',
      startedAt: callStartedAt, completedAt: null, durationMs: null, inputTokens: null, outputTokens: null,
      totalTokens: null, estimatedCostUsd: null, errorCode: null, attempt: 1, traceId: null };
    captureTelemetry(this.telemetry, userId, callSpan);
    const maxRetries = options.streamObserver ? 0 : options.retryPolicy === 'none' ? 0 : this.maxRetries;
    const timeoutMs = Number.isFinite(options.timeoutMs)
      ? Math.max(1000, Math.min(120_000, Math.trunc(options.timeoutMs))) : this.timeoutMs;

    try {
      for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
        if (options.shouldContinue && !(await options.shouldContinue())) throw new Error('LLM request cancelled');
        // Deliberately outside the network catch: budget/DB failures must never retry or bypass accounting.
        const reservation = await this.budgets.reserve(userId, { ...options, taskId, model, messages }, options.onDispatch);
        const span: TelemetrySpanRecord = { ...callSpan, id: `model:${reservation.id}`, parentId: callId,
          kind: 'model', name: 'model-attempt', startedAt: new Date().toISOString(), attempt: attempt + 1 };
        captureTelemetry(this.telemetry, userId, span);
        const outputLimit = reservation.omitOutputLimit ? {} : /^(?:o[1-9](?:-|$)|gpt-5(?:[.-]|$))/u.test(model)
          ? { max_completion_tokens: reservation.maxOutputTokens }
          : { max_tokens: reservation.maxOutputTokens };
        const body = { model, messages, ...outputLimit, ...boundedDeepSeekMode(baseUrl, model) };
        let result: ProviderChatPayload;
        const timing = new VisibleTextTiming();
        let mixedTokens = false;
        let streamTiming: import('./model-stream').StreamTiming | undefined;
        const abort = new AbortController();
        const abortOuter = () => abort.abort();
        options.signal?.addEventListener('abort', abortOuter, { once: true });
        if (options.signal?.aborted) abort.abort();
        let guardBusy = false;
        const guardTimer = options.shouldContinue ? setInterval(() => {
          if (guardBusy) return;
          guardBusy = true;
          void options.shouldContinue!().then(ok => { if (!ok) abort.abort(); }, () => abort.abort()).finally(() => { guardBusy = false; });
        }, 500) : undefined;
        let responseCompletedAt: string;
        try {
          if (options.streamObserver) {
            abort.signal.throwIfAborted();
            const response = await axios.post<Readable>(`${baseUrl}/chat/completions`,
              { ...body, stream: true, stream_options: { include_usage: true } }, {
                headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.apiKey}` },
                timeout: timeoutMs, maxRedirects: 0, proxy: false, responseType: 'stream',
                httpsAgent: config.source === 'user' ? publicHttpsAgent() : undefined,
                validateStatus: () => true, signal: abort.signal,
              });
            if (response.status < 200 || response.status >= 300) {
              response.data.destroy(); throw new ProviderHttpError(response.status);
            }
            let content = '', finish: string | null = null;
            result = {};
            await consumeCompletionStream(response.data, async chunk => {
              abort.signal.throwIfAborted();
              if (chunk.model) result.model = chunk.model;
              if (chunk.usage) {
                result.usage = chunk.usage;
                if (chunk.usage.completion_tokens_details?.reasoning_tokens) mixedTokens = true;
              }
              for (const choice of chunk.choices ?? []) {
                if ((choice.index ?? 0) !== 0) continue;
                if (choice.delta?.reasoning_content || choice.delta?.tool_calls?.length) mixedTokens = true;
                if (choice.delta?.content) {
                  content += choice.delta.content;
                  const visible = await options.streamObserver!.onText?.(choice.delta.content);
                  timing.visible(typeof visible === 'string' ? visible : '');
                }
                if (choice.finish_reason) finish = choice.finish_reason;
              }
            }, abort.signal);
            const flushed = await options.streamObserver.flush?.();
            timing.visible(typeof flushed === 'string' ? flushed : '');
            result.choices = [{ message: { content }, finish_reason: finish }];
            if (!finish) throw new Error('MODEL_STREAM_INCOMPLETE');
            responseCompletedAt = new Date().toISOString();
          } else {
          const response = await axios.post<ProviderChatPayload>(
            `${baseUrl}/chat/completions`,
            body,
            {
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${config.apiKey}`,
            },
            signal: abort.signal,
            timeout: timeoutMs,
            maxRedirects: 0,
            proxy: false,
            httpsAgent: config.source === 'user' ? publicHttpsAgent() : undefined,
            validateStatus: () => true,
            },
          );
          if (response.status < 200 || response.status >= 300) {
            throw new ProviderHttpError(response.status);
          }

          result = response.data;
          responseCompletedAt = new Date().toISOString();
          }
        } catch (error) {
          clearInterval(guardTimer);
          options.signal?.removeEventListener('abort', abortOuter);
          streamTiming = timing.finish(null, false, attempt);
          options.streamObserver?.onTiming?.(streamTiming);
          try { await options.streamObserver?.reset?.(); } catch { /* Preview cleanup cannot change settlement. */ }
          const completedAt = new Date().toISOString();
          const errorCode = error instanceof ProviderHttpError ? `LLM_HTTP_${error.status}`
            : axios.isAxiosError(error) && ['ECONNABORTED', 'ETIMEDOUT'].includes(error.code ?? '')
              ? 'LLM_REQUEST_TIMEOUT' : 'LLM_TRANSPORT_FAILED';
          captureTelemetry(this.telemetry, userId, { ...span, ...(options.streamObserver ? streamTiming : {}), status: 'unknown', completedAt, errorCode });
          // Timeouts/errors are ambiguous: keep the full charge, including on retries.
          // If settlement itself fails, the persisted reservation remains charged and execution stops.
          await this.budgets.settle(userId, reservation.id, undefined, true);
          const safeError = error instanceof ProviderHttpError
            ? error
            : axios.isAxiosError(error) && ['ECONNABORTED', 'ETIMEDOUT'].includes(error.code ?? '')
              ? new Error('LLM_REQUEST_TIMEOUT') : new Error('LLM request failed. Check provider URL and server network.');
          if (
            attempt === maxRetries
            || (error instanceof ProviderHttpError && error.status < 500 && error.status !== 429)
          ) {
            captureTelemetry(this.telemetry, userId, { ...callSpan, status: 'failed', completedAt, errorCode });
            throw safeError;
          }
          // Exponential backoff: 1s, 2s, 4s… (capped implicitly by retry count).
          const delayMs = 1000 * Math.pow(2, attempt);
          this.logger.warn(`LLM call attempt ${attempt + 1} failed; retrying in ${delayMs}ms`);
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          continue;
        }
        clearInterval(guardTimer);
        options.signal?.removeEventListener('abort', abortOuter);
        const rawUsage = result.usage;
        const completeTokenCounts = rawUsage && Number.isSafeInteger(rawUsage.prompt_tokens) && rawUsage.prompt_tokens > 0
          && Number.isSafeInteger(rawUsage.completion_tokens) && rawUsage.completion_tokens >= 0
          && Number.isSafeInteger(rawUsage.total_tokens) && rawUsage.total_tokens >= rawUsage.prompt_tokens + rawUsage.completion_tokens;
        streamTiming = timing.finish(rawUsage?.completion_tokens ?? null, Boolean(completeTokenCounts) && !mixedTokens
          && options.streamObserver?.outputTokenBasis === 'visible_text', attempt);
        options.streamObserver?.onTiming?.(streamTiming);
        try { await options.streamObserver?.reset?.(); } catch { /* Preview cleanup cannot change settlement. */ }
        let usage: Awaited<ReturnType<LlmBudgetService['settle']>>;
        try { usage = await this.budgets.settle(userId, reservation.id, result?.usage); }
        catch (error) {
          captureTelemetry(this.telemetry, userId, { ...span, completedAt: responseCompletedAt,
            status: 'unknown', errorCode: 'LLM_ACCOUNTING_FAILED',
            model: typeof result?.model === 'string' && result.model.trim() ? result.model.trim() : null });
          throw error;
        }
        const choice = result?.choices?.[0];
        const completedAt = new Date().toISOString();
        const known = usage.known === true;
        const observed: TelemetrySpanRecord & Partial<import('./model-stream').StreamTiming> = { ...span,
          ...(options.streamObserver ? streamTiming : {}), completedAt: responseCompletedAt,
          model: typeof result?.model === 'string' && result.model.trim() ? result.model.trim() : null,
          cachedInputTokens: known ? result.usage?.prompt_tokens_details?.cached_tokens ?? result.usage?.cache_read_input_tokens ?? null : null,
          inputTokens: known ? usage.inputTokens : null, outputTokens: known ? usage.outputTokens : null,
          totalTokens: known ? usage.chargedTokens : null,
          estimatedCostUsd: known && reservation.estimateRates
            ? (usage.inputTokens * reservation.estimateRates.inputUsdPerMillion
              + usage.outputTokens * reservation.estimateRates.outputUsdPerMillion) / 1_000_000 : null };
        // A billed but incomplete response is not a decision. Do not retry or
        // substitute hidden reasoning for final content, and keep its usage.
        if (choice?.finish_reason === 'length') {
          captureTelemetry(this.telemetry, userId, { ...observed, status: 'failed', errorCode: 'LLM_OUTPUT_LIMIT' });
          captureTelemetry(this.telemetry, userId, { ...callSpan, completedAt, status: 'failed', errorCode: 'LLM_OUTPUT_LIMIT' });
          throw new ModelResponseError('LLM_OUTPUT_LIMIT');
        }
        const content = choice?.message?.content;
        if (typeof content !== 'string' || !content.trim()) {
          captureTelemetry(this.telemetry, userId, { ...observed, status: 'failed', errorCode: 'LLM_EMPTY_RESPONSE' });
          captureTelemetry(this.telemetry, userId, { ...callSpan, completedAt, status: 'failed', errorCode: 'LLM_EMPTY_RESPONSE' });
          throw new ModelResponseError('LLM_EMPTY_RESPONSE');
        }
        captureTelemetry(this.telemetry, userId, { ...observed, status: 'completed' });
        captureTelemetry(this.telemetry, userId, { ...callSpan, completedAt, status: 'completed' });
        options.onExecuted?.({ provider: new URL(baseUrl).origin, model: typeof result.model === 'string' && result.model.trim() ? result.model.trim() : 'unreported', identityVerified: Boolean(typeof result.model === 'string' && result.model.trim()) });
        return {
          content,
          promptTokens: usage.inputTokens,
          completionTokens: usage.outputTokens,
          totalTokens: usage.chargedTokens,
          usageKnown: known,
        };
      }

      // Unreachable: loop always either returns or throws.
      throw new Error('Unreachable');
    } catch (error) {
      const cancelled = error instanceof Error && error.message === 'LLM request cancelled';
      const code = error instanceof ModelResponseError ? error.code
        : error instanceof ProviderHttpError ? `LLM_HTTP_${error.status}`
          : error instanceof Error && error.message === 'LLM_REQUEST_TIMEOUT' ? 'LLM_REQUEST_TIMEOUT' : 'LLM_CALL_FAILED';
      captureTelemetry(this.telemetry, userId, { ...callSpan, completedAt: new Date().toISOString(),
        status: cancelled ? 'cancelled' : 'failed', errorCode: cancelled ? 'LLM_CANCELLED' : code });
      throw error;
    }
  }

  private async chatLocal(messages: ChatMessage[], userId: string, route: Extract<ModelRoute, { mode: 'local' }>,
    options: LlmCallOptions): Promise<ChatResponse> {
    const key = route.agentId;
    const previous = LlmService.localQueues.get(key) ?? Promise.resolve();
    let release!: () => void;
    const done = new Promise<void>(resolve => { release = resolve; });
    const queued = previous.catch(() => undefined).then(() => done);
    LlmService.localQueues.set(key, queued);
    try {
      await previous.catch(() => undefined);
      if (options.shouldContinue && !await options.shouldContinue()) throw new Error('LLM request cancelled');
      const agents = this.localAgents();
      await agents.validate(userId, route.agentId, route.agentSettings);
      const taskId = options.taskId ?? randomUUID();
      const purpose = options.purpose ?? randomUUID();
      const messageId = createHash('sha256').update(JSON.stringify([userId, taskId, purpose, route.agentId])).digest('hex');
      let result: Awaited<ReturnType<LocalAgentsService['execute']>>;
      try { result = await agents.execute(userId, {
        agentId: route.agentId, agentSettings: route.agentSettings, messageId,
        activityContext: options.telemetryContext ? {
          sessionId: options.telemetryContext.sessionId, revision: options.telemetryContext.revision,
          cycleId: options.telemetryContext.cycleId, memberId: options.telemetryContext.memberId ?? route.agentId,
          memberName: options.telemetryContext.memberId ?? 'Agent', turn: 0, language: 'en',
        } : undefined,
        prompt: messages.map(message => `${message.role.toUpperCase()}:\n${message.content}`).join('\n\n'),
        onDispatch: options.onDispatch,
        onTask: async () => undefined, onProgress: options.onProgress ?? (async () => undefined),
        shouldContinue: options.shouldContinue ?? (async () => true),
      }); } catch (error) {
        if (options.purpose === 'portfolio-report' && error instanceof LocalAgentError
          && error.code === 'LOCAL_PAUSED' && error.taskId
          && await agents.waitForTaskSettlement(userId, error.taskId)) {
          throw new LocalAgentError('LOCAL_CANCELLED', error.taskId, error.contextId);
        }
        throw error;
      }
      if (options.shouldContinue && !await options.shouldContinue()) throw new Error('LLM request cancelled');
      if (!result.text.trim()) throw new ModelResponseError('LLM_EMPTY_RESPONSE');
      const known = typeof result.usageTokens === 'number';
      return { content: result.text, promptTokens: 0, completionTokens: 0,
        totalTokens: typeof result.usageTokens === 'number' ? result.usageTokens : 0, usageKnown: known };
    } finally {
      release();
      if (LlmService.localQueues.get(key) === queued) LlmService.localQueues.delete(key);
    }
  }

  /**
   * JSON-mode wrapper: prepend a system message forcing strict JSON output,
   * then clean + parse the response. Cleaning steps:
   *   1. Strip leading/trailing ```json fences if present.
   *   2. Try JSON.parse directly.
   *   3. On failure, regex-scan for the outermost {…} block and retry parse
   *      (handles LLM prose around the JSON).
   *   4. Still failing → return a safe error without echoing private model content.
   */
  private async chatJSON(
    messages: ChatMessage[],
    tier: 'fast' | 'slow',
    userId: string,
    options?: LlmCallOptions,
  ): Promise<{ data: unknown; tokens: number; tokensKnown?: boolean }> {
    const result = await this.chat(jsonChatMessages(messages), tier, userId, options);
    await options?.onResponseReceived?.(result);

    let cleaned = result.content.trim();
    // Strip markdown code fences (```json … ```) if the LLM wrapped the output.
    if (cleaned.startsWith('```')) {
      cleaned = cleaned.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
    }

    try {
      const parsed = JSON.parse(cleaned);
      return { data: parsed, tokens: result.totalTokens,
        ...(result.usageKnown === undefined ? {} : { tokensKnown: result.usageKnown }) };
    } catch (parseError) {
      // Fallback: extract the first balanced-looking JSON object from the text.
      const match = cleaned.match(/\{[\s\S]*\}/);
      if (match) {
        try {
          const parsed = JSON.parse(match[0]);
          return { data: parsed, tokens: result.totalTokens,
            ...(result.usageKnown === undefined ? {} : { tokensKnown: result.usageKnown }) };
        } catch {
          // fall through to final throw
        }
      }
      throw new ModelResponseError('LLM_INVALID_JSON');
    }
  }
}

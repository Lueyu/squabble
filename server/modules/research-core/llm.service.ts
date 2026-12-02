import { registeredPrompt } from './prompt-registry';
import { MAX_BUFFERED_MODEL_BYTES, VisibleTextTiming, consumeCompletionStream, isJsonResponseMediaType, readBoundedResponseText } from './model-stream';
import type { ModelStreamObserver } from './model-step.interface';
import { Readable } from 'node:stream';
/** Per-user completion gateway. Every transport has a reservation; ambiguous outcomes are never resent. */
import { Injectable, Optional } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { ModuleRef } from '@nestjs/core';
import axios from 'axios';
import { resolveModelCapabilities } from '../llm-budget/model-registry';
import { gatewayCancellation } from './gateway-cancellation';
import { isUnbilledGatewayRejection } from './gateway-response';
import { GatewayCircuitOpen, GatewayUnbilledTransportError, isPreConnectFailure, modelGateway, parseRetryAfterMs, retryDelayMs, sleepWithAbort, unbilledGatewayStatuses } from './gateway-resilience';
import { decodeStructured, structuredResponseFormat, structuredOutputInstruction, type StructuredOutput } from './structured-output';

import { SettingsService } from '../settings/settings.service';
import { normalizePublicLlmBaseUrl, publicHttpsAgent } from '../settings/settings-security';
import { cacheBreakpointMessages } from '../llm-budget/prompt-prefix';
import { modelInputBudget, usageCostUsd } from '../llm-budget/llm-budget.rules';
import { LlmBudgetService } from '../llm-budget/llm-budget.service';
import type { ModelRoute } from '../../../shared/model-route.interface';
import type { LocalAgentsService } from '../local-agents/local-agents.service';
import { LocalAgentError } from '../local-agents/local-agents.types';
import { parseModelRoute } from '../settings/model-route.rules';
import { captureTelemetry, TelemetryCaptureService } from '../telemetry/telemetry-capture.service';
import type { TelemetrySpanRecord } from '../../../shared/telemetry.interface';

export interface GatewayTiming {
  queueMs: number;
  guardMs: number;
  assembleMs: number;
  retryCount: number;
  totalMs: number;
  cachedInputTokens: number | null;
}

export interface LlmCallOptions {
  promptVersion?: string;
  streamObserver?: ModelStreamObserver;
  /** Explicit opt-in for compatible gateways accepting Anthropic cache_control content parts. */
  promptCaching?: boolean;
  signal?: AbortSignal;
  structuredOutput?: StructuredOutput;
  /** Explicit server-owned allowlist; never infer credentials or silently switch a pinned connection. */
  fallbackConnectionIds?: readonly string[];
  onGatewayTiming?: (timing: GatewayTiming) => void;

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
  onResponseReceived?: (response: { content: string; totalTokens: number; usageKnown?: boolean; schemaName?: string; strictJsonSchema?: boolean; responseErrorCode?: string }) => Promise<void>;
  /** Explicit server-owned correlation; never inferred from arbitrary task identifiers. */
  telemetryContext?: { sessionId: string; revision: number; cycleId: string; memberId?: string; parentId?: string };
}

class ProviderHttpError extends Error {
  constructor(readonly status: number, readonly unbilled = false, readonly retryAfterMs?: number) {
    super(`LLM provider returned HTTP ${status}`);
  }
}

class ModelResponseError extends Error {
  constructor(readonly code: 'LLM_OUTPUT_LIMIT' | 'LLM_EMPTY_RESPONSE' | 'LLM_INVALID_JSON' | 'LLM_OUTPUT_REJECTED' | 'LLM_FINISH_REASON_UNKNOWN') {
    super(code);
  }
}

async function checkCompletionAllowed(options: LlmCallOptions): Promise<void> {
  if (options.signal?.aborted) throw new Error('LLM request cancelled');
  if (options.shouldContinue && !await options.shouldContinue()) throw new Error('LLM request cancelled');
  if (options.signal?.aborted) throw new Error('LLM request cancelled');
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
  const protocol = registeredPrompt('llm.json-protocol').template;
  const system = messages.filter(message => message.role === 'system');
  return [{ role: 'system', content: protocol + (system.length ? '\n' + system[0].content : '') },
    ...system.slice(1), ...messages.filter(message => message.role !== 'system')];
}

/** The raw content + token usage returned by a chat call. */
interface ChatResponse {
  content: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  /** Native Agent usage may be unavailable; zero tokens must not imply known zero cost. */
  usageKnown?: boolean;
  provider?: string;
  model?: string;
  supportsJsonSchema?: boolean;
  attemptSpanId?: string;
  runId?: string;
  receiptSaved?: boolean;
}

interface ProviderChatPayload {
  model?: string;
  choices?: Array<{ message?: { content?: string | null; refusal?: unknown }; finish_reason?: string | null }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number; prompt_tokens_details?: { cached_tokens?: number }; prompt_cache_hit_tokens?: number; completion_tokens_details?: { reasoning_tokens?: number }; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
}

@Injectable()
export class LlmService {
  private static readonly localQueues = new Map<string, Promise<void>>();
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
  async getInputLimit(userId: string, options: LlmCallOptions = {}, tier: 'fast' | 'slow' = 'slow'): Promise<number> {
    const settings = await this.budgets.getSettings(userId);
    const model = await this.getBudgetModel(userId, options, tier);
    return modelInputBudget(model, settings, options.maxOutputTokens);
  }

  async getBudgetModel(userId: string, options: LlmCallOptions = {}, tier: 'fast' | 'slow' = 'slow'): Promise<string> {
    const config = await this.settings.getLlmConfig(userId, options.connectionId);
    return config ? tier === 'fast' ? config.fastModel : config.slowModel : '';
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
  async chatFastJSON<T>(messages: ChatMessage[], userId: string, options: LlmCallOptions & { structuredOutput: StructuredOutput<T> }): Promise<{ data: T; tokens: number; tokensKnown?: boolean }>;
  async chatFastJSON(messages: ChatMessage[], userId: string, options?: LlmCallOptions): Promise<{ data: unknown; tokens: number; tokensKnown?: boolean }>;
  async chatFastJSON(messages: ChatMessage[], userId: string, options?: LlmCallOptions): Promise<{ data: unknown; tokens: number; tokensKnown?: boolean }> {
    return this.chatJSON(messages, 'fast', userId, options);
  }

  /** JSON-mode chat on the slow model; returns parsed object + token count. */
  async chatSlowJSON<T>(messages: ChatMessage[], userId: string, options: LlmCallOptions & { structuredOutput: StructuredOutput<T> }): Promise<{ data: T; tokens: number; tokensKnown?: boolean }>;
  async chatSlowJSON(messages: ChatMessage[], userId: string, options?: LlmCallOptions): Promise<{ data: unknown; tokens: number; tokensKnown?: boolean }>;
  async chatSlowJSON(messages: ChatMessage[], userId: string, options?: LlmCallOptions): Promise<{ data: unknown; tokens: number; tokensKnown?: boolean }> {
    return this.chatJSON(messages, 'slow', userId, options);
  }

  /**
   * Logical completion: a live cancellation scope spans safe retries and explicitly authorized fallbacks.
   * Accounting, ambiguous transport failures and invalid completed responses never authorize replay.
   */
  private async chat(messages: ChatMessage[], tier: 'fast' | 'slow', userId: string, options: LlmCallOptions = {}): Promise<ChatResponse> {
    const cancellation = gatewayCancellation(options.signal, options.shouldContinue);
    try {
      await cancellation.check();
      cancellation.start();
      const connections = [...new Set([options.connectionId, ...(options.fallbackConnectionIds ?? [])])];
      const taskId = options.taskId ?? randomUUID();
      let nextAttempt = 0;
      let requiredStrictSchema = false;
      if (options.structuredOutput && connections.length > 1) {
        const primary = await this.settings.getLlmConfig(userId, options.connectionId);
        if (primary) requiredStrictSchema = resolveModelCapabilities(tier === 'fast' ? primary.fastModel : primary.slowModel).supportsJsonSchema;
      }
      for (let index = 0; index < connections.length; index++) {
        if (index > 0) {
          const fallback = await this.settings.getLlmConfig(userId, connections[index]);
          if (!fallback) throw new Error('LLM_FALLBACK_UNAVAILABLE');
          const capabilities = resolveModelCapabilities(tier === 'fast' ? fallback.fastModel : fallback.slowModel);
          if (requiredStrictSchema && !capabilities.supportsJsonSchema) continue;
        }
        try {
          return await this.chatAtConnection(messages, tier, userId, { ...options, taskId, signal: cancellation.signal, connectionId: connections[index],
            shouldContinue: async () => { await cancellation.check(); return true; },
            onGatewayTiming: timing => { nextAttempt = timing.retryCount + 1; options.onGatewayTiming?.(timing); },
          }, nextAttempt);
        } catch (error) {
          cancellation.signal.throwIfAborted();
          const safe = error instanceof GatewayCircuitOpen || error instanceof ProviderHttpError && error.unbilled && unbilledGatewayStatuses.has(error.status)
            || error instanceof GatewayUnbilledTransportError;
          if (!safe || index === connections.length - 1 || options.route?.mode === 'local' || options.route?.mode === 'basic') throw error;
        }
      }
      throw new Error('LLM_FALLBACK_CAPABILITY_MISMATCH');
    } finally { cancellation.dispose(); }
  }

  private async chatAtConnection(
    messages: ChatMessage[],
    tier: 'fast' | 'slow',
    userId: string,
    options: LlmCallOptions = {},
    attemptOffset = 0,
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
    const capabilities = resolveModelCapabilities(model);
    const responseFormat = options.structuredOutput ? structuredResponseFormat(options.structuredOutput, capabilities.supportsJsonSchema) : undefined;

    // All retries share a task id, but every attempted HTTP request has its own reservation.
    const taskId = options.taskId ?? randomUUID();
    const callId = `call:${randomUUID()}`;
    const callStartedAt = new Date().toISOString();
    const correlation = options.telemetryContext;
    const runId = correlation ? `research:${correlation.sessionId}:${correlation.revision}:${correlation.cycleId}` : `model:${callId}`;
    const provenance = { promptVersion: options.promptVersion ?? null };
    const callSpan: TelemetrySpanRecord = { ...provenance, id: callId, parentId: correlation?.parentId ?? null, runId, sourceId: taskId,
      sessionId: correlation?.sessionId ?? null, revision: correlation?.revision ?? null,
      kind: 'task', name: 'model-call', title: 'Model call', scene: 'analysis', status: 'running',
      agentId: correlation?.memberId ?? null, agentName: null, provider: new URL(baseUrl).origin, model: null, executionMode: 'api',
      startedAt: callStartedAt, completedAt: null, durationMs: null, inputTokens: null, outputTokens: null,
      totalTokens: null, estimatedCostUsd: null, errorCode: null, attempt: 1, traceId: null };
    captureTelemetry(this.telemetry, userId, callSpan);
    const maxRetries = options.retryPolicy === 'none' ? 0 : this.maxRetries;
    const timeoutMs = Number.isFinite(options.timeoutMs)
      ? Math.max(1000, Math.min(120_000, Math.trunc(options.timeoutMs))) : this.timeoutMs;

    try {
      for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
        const attemptStarted = performance.now();
        const attemptStartedAt = new Date().toISOString();
        options.signal?.throwIfAborted();
        const lease = await modelGateway.acquire(new URL(baseUrl).origin, options.signal);
        const queueMs = Math.floor(performance.now() - attemptStarted);
        const guardStarted = performance.now();
        let outcome: 'success' | 'failure' | 'neutral' = 'neutral';
        try {
          if (options.shouldContinue && !(await options.shouldContinue())) throw new Error('LLM request cancelled');
          options.signal?.throwIfAborted();
          // Deliberately outside the network catch: budget/DB failures must never retry or bypass accounting.
          const reservation = await this.budgets.reserve(userId, { ...options, taskId, model, providerBaseUrl: baseUrl, messages }, options.onDispatch);
          const guardMs = Math.floor(performance.now() - guardStarted);
          const assemblyStarted = performance.now();
          const span: TelemetrySpanRecord = { ...callSpan, id: `model:${reservation.id}`, parentId: callId,
            kind: 'model', name: 'model-attempt', startedAt: attemptStartedAt, attempt: attempt + attemptOffset + 1 };
          captureTelemetry(this.telemetry, userId, span);
          const outputLimit = reservation.omitOutputLimit ? {} : /^(?:o[1-9](?:-|$)|gpt-5(?:[.-]|$))/u.test(model)
            ? { max_completion_tokens: reservation.maxOutputTokens }
            : { max_tokens: reservation.maxOutputTokens };
          const body = { model, messages: cacheBreakpointMessages(messages, options.promptCaching === true
            && capabilities.supportsPromptCaching), ...outputLimit, ...boundedDeepSeekMode(baseUrl, model),
            ...(responseFormat ? { response_format: responseFormat } : {}) };
          const assembleMs = Math.floor(performance.now() - assemblyStarted);
          let attemptEnded: number | undefined;
          const timing = (cachedInputTokens: number | null = null): GatewayTiming => ({ queueMs, guardMs, assembleMs,
            retryCount: attempt + attemptOffset, totalMs: Math.floor((attemptEnded ?? performance.now()) - attemptStarted), cachedInputTokens });
          const visibleTiming = new VisibleTextTiming();
          let mixedTokens = false;
          const visibleMeasurement = (outputTokens: number | null, known: boolean) => visibleTiming.finish(outputTokens, known
            && !mixedTokens && options.streamObserver?.outputTokenBasis === 'visible_text', attempt + attemptOffset);
          let transportStarted = false;
          let acceptedResponse = false;
          let result: ProviderChatPayload;
          let responseCompletedAt: string;
          try {
            options.signal?.throwIfAborted();
            transportStarted = true;
            if (options.streamObserver) {
              visibleTiming.dispatch();
              const response = await axios.post<Readable>(`${baseUrl}/chat/completions`,
                { ...body, stream: true, stream_options: { include_usage: true } }, {
                  headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.apiKey}` },
                  timeout: timeoutMs, signal: options.signal, maxRedirects: 0, proxy: false,
                  httpsAgent: config.source === 'user' ? publicHttpsAgent() : undefined,
                  validateStatus: () => true, responseType: 'stream',
                });
              if (response.status < 200 || response.status >= 300) {
                let text = '';
                for await (const bytes of response.data) {
                  options.signal?.throwIfAborted(); text += Buffer.from(bytes).toString('utf8');
                  if (text.length > 32_000) { response.data.destroy(); throw new Error('MODEL_ERROR_BODY_LIMIT'); }
                }
                let errorBody: unknown;
                try { errorBody = JSON.parse(text); } catch { errorBody = text; }
                const unbilled = isUnbilledGatewayRejection(response.status, errorBody);
                throw new ProviderHttpError(response.status, unbilled, parseRetryAfterMs(response.headers?.['retry-after']));
              }
              acceptedResponse = true;
              if (isJsonResponseMediaType(response.headers?.['content-type'])) {
                const bytes = Readable.toWeb(response.data, { strategy: { highWaterMark: 0 } }) as ReadableStream<Uint8Array>;
                const text = await readBoundedResponseText(bytes, MAX_BUFFERED_MODEL_BYTES, options.signal);
                result = JSON.parse(text);
              } else {
                let content = '', finish: string | null = null, refusal: unknown;
                result = {};
                try {
                  await consumeCompletionStream(response.data, async chunk => {
                    options.signal?.throwIfAborted();
                    if (chunk.model) result.model = chunk.model;
                    if (chunk.usage) {
                      result.usage = chunk.usage;
                      if (chunk.usage.completion_tokens_details?.reasoning_tokens) mixedTokens = true;
                    }
                    for (const choice of chunk.choices ?? []) {
                      if ((choice.index ?? 0) !== 0) continue;
                      if (choice.delta?.reasoning_content || choice.delta?.tool_calls?.length) mixedTokens = true;
                      if (choice.delta?.refusal !== undefined && choice.delta.refusal !== null && choice.delta.refusal !== '') refusal = choice.delta.refusal;
                      if (choice.delta?.content) {
                        content += choice.delta.content;
                        const visible = await options.streamObserver!.onText?.(choice.delta.content);
                        visibleTiming.visible(typeof visible === 'string' ? visible : '');
                      }
                      if (choice.finish_reason) finish = choice.finish_reason;
                    }
                  }, options.signal);
                  const flushed = await options.streamObserver.flush?.();
                  visibleTiming.visible(typeof flushed === 'string' ? flushed : '');
                  if (!finish) throw new Error('MODEL_STREAM_INCOMPLETE');
                  result.choices = [{ message: { content, refusal }, finish_reason: finish }];
                } finally { response.data.destroy(); }
              }
            } else {
              const response = await axios.post<ProviderChatPayload>(
                `${baseUrl}/chat/completions`,
                body,
                {
                  headers: {
                    'Content-Type': 'application/json',
                    Authorization: `Bearer ${config.apiKey}`,
                  },
                  timeout: timeoutMs,
                  signal: options.signal,
                  maxRedirects: 0,
                  proxy: false,
                  httpsAgent: config.source === 'user' ? publicHttpsAgent() : undefined,
                  validateStatus: () => true,
                },
              );
              if (response.status < 200 || response.status >= 300) {
                const unbilled = isUnbilledGatewayRejection(response.status, response.data);
                throw new ProviderHttpError(response.status, unbilled, parseRetryAfterMs(response.headers?.['retry-after']));
              }

              result = response.data;
            }

            attemptEnded = performance.now();
            outcome = 'success';
            lease.finish(outcome);
            responseCompletedAt = new Date().toISOString();
          } catch (error) {
            attemptEnded = performance.now();
            const completedAt = new Date().toISOString();
            const errorCode = error instanceof ProviderHttpError ? `LLM_HTTP_${error.status}`
              : axios.isAxiosError(error) && ['ECONNABORTED', 'ETIMEDOUT'].includes(error.code ?? '')
                ? 'LLM_REQUEST_TIMEOUT' : 'LLM_TRANSPORT_FAILED';
            const unbilled = !transportStarted || error instanceof ProviderHttpError && error.unbilled || !acceptedResponse && isPreConnectFailure(error);
            const retryable = unbilled && (error instanceof ProviderHttpError && unbilledGatewayStatuses.has(error.status) || isPreConnectFailure(error));
            // 4xx quota/authentication failures belong to a credential, not every
            // owner using this origin. Capacity and 5xx/network health stay shared.
            outcome = error instanceof ProviderHttpError ? error.status >= 500 ? 'failure' : 'neutral'
              : retryable || !unbilled ? 'failure' : 'neutral';
            lease.finish(outcome);
            const measured = { ...(options.streamObserver ? visibleMeasurement(null, false) : {}), ...timing() };
            try { options.streamObserver?.onTiming?.({ ...visibleMeasurement(null, false), queueMs }); } catch { /* Timing is observational. */ }
            captureTelemetry(this.telemetry, userId, { ...span, ...measured, status: unbilled ? 'failed' : 'unknown', completedAt, errorCode });
            // Only proven pre-execution rejections may release the charge.
            await this.budgets.settle(userId, reservation.id,
              unbilled ? { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } : undefined, true);
            try { options.onGatewayTiming?.(measured); } catch { /* Timing cannot change accounting or dispatch. */ }
            if (!retryable || attempt === maxRetries || options.signal?.aborted) {
              if (error instanceof ProviderHttpError) throw error;
              if (unbilled && isPreConnectFailure(error)) throw new GatewayUnbilledTransportError();
              if (options.signal?.aborted) throw new Error('LLM request cancelled');
              throw new Error(errorCode === 'LLM_REQUEST_TIMEOUT' ? 'LLM_REQUEST_TIMEOUT' : 'LLM request failed. Check provider URL and server network.');
            }
            // Release the provider slot before backoff; it is not an in-flight request.
            lease.finish(outcome);
            await sleepWithAbort(retryDelayMs(attempt, error instanceof ProviderHttpError ? error.retryAfterMs : undefined), options.signal);
            continue;
          }
          let usage: Awaited<ReturnType<LlmBudgetService['settle']>>;
          try { usage = await this.budgets.settle(userId, reservation.id, result?.usage); }
          catch (error) {
            const measured = { ...(options.streamObserver ? visibleMeasurement(null, false) : {}), ...timing() };
            try { options.streamObserver?.onTiming?.({ ...visibleMeasurement(null, false), queueMs }); } catch { /* Timing is observational. */ }
            try { options.onGatewayTiming?.(measured); } catch { /* Observation cannot affect settlement. */ }
            captureTelemetry(this.telemetry, userId, { ...span, ...measured, completedAt: responseCompletedAt,
              status: 'unknown', errorCode: 'LLM_ACCOUNTING_FAILED',
              model: typeof result?.model === 'string' && result.model.trim() ? result.model.trim() : null });
            throw error;
          }
          const choice = result?.choices?.[0];
          const refusal = choice?.message?.refusal;
          const responseErrorCode = choice?.finish_reason === 'length' ? 'LLM_OUTPUT_LIMIT'
            : refusal !== undefined && refusal !== null && refusal !== ''
              || ['content_filter', 'safety', 'refusal'].includes(choice?.finish_reason ?? '') ? 'LLM_OUTPUT_REJECTED'
              : choice?.finish_reason !== 'stop' ? 'LLM_FINISH_REASON_UNKNOWN' : undefined;
          const completedAt = new Date().toISOString();
          const known = usage.known === true;
          const rawCached = usage.cachedInputTokens ?? result?.usage?.prompt_tokens_details?.cached_tokens ?? result?.usage?.prompt_cache_hit_tokens;
          const cachedInputTokens = known && Number.isSafeInteger(rawCached) && rawCached >= 0 && rawCached <= usage.inputTokens ? rawCached : null;
          const measured = { ...(options.streamObserver ? visibleMeasurement(known ? usage.outputTokens : null, known) : {}), ...timing(cachedInputTokens) };
          try { options.streamObserver?.onTiming?.({ ...visibleMeasurement(known ? usage.outputTokens : null, known), queueMs }); } catch { /* Timing is observational. */ }
          try { options.onGatewayTiming?.(measured); } catch { /* Timing cannot change accounting or dispatch. */ }
          const cost = known && reservation.estimateRates ? usageCostUsd(usage, reservation.estimateRates) : null;
          const observed: TelemetrySpanRecord = { ...span, ...measured, completedAt: responseCompletedAt,
            model: typeof result?.model === 'string' && result.model.trim() ? result.model.trim() : null,
            inputTokens: known ? usage.inputTokens : null, outputTokens: known ? usage.outputTokens : null,
            totalTokens: known ? usage.chargedTokens : null,
            estimatedCostUsd: cost === null ? null : Number(cost) };
          try {
            // The inference is already billed. Retain its private receipt even
            // if cancellation arrived while accounting was awaiting the DB.
            await options.onResponseReceived?.({ content: typeof choice?.message?.content === 'string' ? choice.message.content : '',
              totalTokens: usage.chargedTokens, usageKnown: known,
              ...(responseErrorCode ? { responseErrorCode } : {}),
              ...(options.structuredOutput ? { schemaName: options.structuredOutput.name,
                strictJsonSchema: capabilities.supportsJsonSchema } : {}) });
            await checkCompletionAllowed(options);
          }
          catch (error) {
            const cancelled = options.signal?.aborted || error instanceof Error && error.message === 'LLM request cancelled';
            captureTelemetry(this.telemetry, userId, { ...observed, status: cancelled ? 'cancelled' : 'failed',
              errorCode: cancelled ? 'LLM_CANCELLED' : 'LLM_RESPONSE_RECEIPT_FAILED' });
            throw error;
          }
          // A billed but incomplete response is not a decision. Do not retry or
          // substitute hidden reasoning for final content, and keep its usage.
          if (choice?.finish_reason === 'length') {
            captureTelemetry(this.telemetry, userId, { ...observed, status: 'failed', errorCode: 'LLM_OUTPUT_LIMIT' });
            captureTelemetry(this.telemetry, userId, { ...callSpan, completedAt, status: 'failed', errorCode: 'LLM_OUTPUT_LIMIT' });
            throw new ModelResponseError('LLM_OUTPUT_LIMIT');
          }
          if (refusal !== undefined && refusal !== null && refusal !== ''
            || ['content_filter', 'safety', 'refusal'].includes(choice?.finish_reason ?? '')) {
            captureTelemetry(this.telemetry, userId, { ...observed, status: 'failed', errorCode: 'LLM_OUTPUT_REJECTED' });
            throw new ModelResponseError('LLM_OUTPUT_REJECTED');
          }
          if (choice?.finish_reason !== 'stop') {
            captureTelemetry(this.telemetry, userId, { ...observed, status: 'failed', errorCode: 'LLM_FINISH_REASON_UNKNOWN' });
            throw new ModelResponseError('LLM_FINISH_REASON_UNKNOWN');
          }
          const content = choice?.message?.content;
          if (typeof content !== 'string' || !content.trim()) {
            captureTelemetry(this.telemetry, userId, { ...observed, status: 'failed', errorCode: 'LLM_EMPTY_RESPONSE' });
            captureTelemetry(this.telemetry, userId, { ...callSpan, completedAt, status: 'failed', errorCode: 'LLM_EMPTY_RESPONSE' });
            throw new ModelResponseError('LLM_EMPTY_RESPONSE');
          }
          captureTelemetry(this.telemetry, userId, { ...observed, status: 'completed' });
          captureTelemetry(this.telemetry, userId, { ...callSpan, completedAt, status: 'completed' });
          if (options.shouldContinue && !await options.shouldContinue()) throw new Error('LLM request cancelled');
          options.signal?.throwIfAborted();
          options.onExecuted?.({ provider: new URL(baseUrl).origin, model: typeof result.model === 'string' && result.model.trim() ? result.model.trim() : 'unreported', identityVerified: Boolean(typeof result.model === 'string' && result.model.trim()) });
          options.signal?.throwIfAborted();
          return {
            content,
            promptTokens: usage.inputTokens,
            completionTokens: usage.outputTokens,
            totalTokens: usage.chargedTokens,
            usageKnown: known,
            provider: new URL(baseUrl).origin,
            model: typeof result.model === 'string' && result.model.trim() ? result.model.trim() : undefined,
            supportsJsonSchema: capabilities.supportsJsonSchema,
            attemptSpanId: span.id, runId,
            receiptSaved: Boolean(options.onResponseReceived),
          };
        } finally {
          lease.finish(outcome);
          try { await options.streamObserver?.reset?.(); } catch { /* Preview cleanup cannot change accounting. */ }
        }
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
        totalTokens: typeof result.usageTokens === 'number' ? result.usageTokens : 0, usageKnown: known, provider: 'local', model: route.agentSettings?.model || route.agentId };
    } finally {
      release();
      if (LlmService.localQueues.get(key) === queued) LlmService.localQueues.delete(key);
    }
  }

  /** Local schema checks and at most one explicitly authorized, separately budgeted repair. */
  private async chatJSON(messages: ChatMessage[], tier: 'fast' | 'slow', userId: string,
    options: LlmCallOptions = {}): Promise<{ data: unknown; tokens: number; tokensKnown?: boolean }> {
    const taskId = options.taskId ?? randomUUID();
    let packed = jsonChatMessages(messages);
    const output = options.structuredOutput;
    if (output && !output.schemaInMessages) packed = jsonChatMessages([{ role: 'system', content: structuredOutputInstruction(output) }, ...messages]);
    let tokens = 0;
    let known: boolean | undefined;
    for (let repair = 0; repair <= 1; repair++) {
      const saveReceipt = options.onResponseReceived;
      const receive: LlmCallOptions['onResponseReceived'] = saveReceipt ? async response => {
        await saveReceipt({ ...response, totalTokens: tokens + response.totalTokens,
          ...(output ? { schemaName: output.name, strictJsonSchema: response.strictJsonSchema === true } : {}),
          ...(known === false || response.usageKnown === false ? { usageKnown: false } : {}) });
      } : undefined;
      const result = await this.chat(packed, tier, userId, { ...options, taskId,
        promptVersion: options.promptVersion ?? registeredPrompt('llm.json-protocol').promptVersion,
        onResponseReceived: receive,
        ...(repair ? { purpose: `${(options.purpose ?? 'analysis').slice(0, 145)}:json-repair` } : {}) });
      if (!result.receiptSaved) await receive?.(result);
      tokens += result.totalTokens;
      known = known === false || result.usageKnown === false ? false : result.usageKnown;
      await checkCompletionAllowed(options);
      const startedAt = new Date().toISOString();
      const started = performance.now();
      const parsed = decodeStructured(result.content, output, result.supportsJsonSchema === true);
      const valid = !parsed.diagnostics.length;
      const id = `validation:${randomUUID()}`;
      const correlation = options.telemetryContext;
      captureTelemetry(this.telemetry, userId, {
        id, parentId: result.attemptSpanId ?? correlation?.parentId ?? null,
        runId: result.runId ?? (correlation ? `research:${correlation.sessionId}:${correlation.revision}:${correlation.cycleId}` : `model:${taskId}`),
        sourceId: taskId, sessionId: correlation?.sessionId ?? null, revision: correlation?.revision ?? null,
        kind: 'task', name: 'model-schema-validation', title: 'Model output validation', scene: 'analysis',
        status: valid ? 'completed' : 'failed', agentId: correlation?.memberId ?? null, agentName: null,
        provider: result.provider ?? null, model: result.model ?? 'unreported', executionMode: result.provider === 'local' ? 'local' : 'api', startedAt,
        completedAt: new Date().toISOString(), durationMs: performance.now() - started,
        inputTokens: null, outputTokens: null, totalTokens: null, estimatedCostUsd: null,
        errorCode: valid ? null : 'LLM_INVALID_JSON', attempt: repair + 1, traceId: null,
      });
      if (valid) return { data: parsed.data, tokens, ...(known === undefined ? {} : { tokensKnown: known }) };
      // Only explicit field-level failures authorize a repair. Syntax/root failures,
      // strict-decoding failures, unknown usage and untyped calls keep their receipt without another generation.
      if (!output?.repair || !parsed.fieldErrorsOnly || result.supportsJsonSchema !== false || result.usageKnown !== true || repair) throw new ModelResponseError('LLM_INVALID_JSON');
      packed = [...packed, { role: 'assistant', content: result.content }, { role: 'user',
        content: `Repair the output once. Keep supported facts unchanged. Field diagnostics: ${parsed.diagnostics.join('; ')}. Return the complete JSON document matching the contract.` }];
    }
    throw new ModelResponseError('LLM_INVALID_JSON');
  }
}

import { Inject, Injectable, Optional } from '@nestjs/common';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { generateText, jsonSchema, stepCountIs } from 'ai';
import type { JSONSchema7, ToolSet } from 'ai';
import axios from 'axios';
import { resolveModelCapabilities } from '../llm-budget/model-registry';
import { jsonActionMessages } from './model-step.messages';
import { settleTokenUsage } from '../llm-budget/llm-budget.rules';
import { GatewayCircuitOpen, GatewayResilience, modelGateway, parseRetryAfterMs, retryDelayMs, sleepWithAbort } from './gateway-resilience';
import { normalizePublicLlmBaseUrl, publicHttpsAgent } from '../settings/settings-security';
import { validateAgentToolDescriptor } from '../../common/agent-contract';
import { ModelStepTransportError, type ModelStepConnection, type ModelStepRequest, type ModelStepResult } from './model-step.interface';

export { ModelStepTransportError } from './model-step.interface';

export interface ModelStepRetryOptions {
  retryBaseDelayMs?: number;
  maxRetries?: number;
}


function isPreSocketUrlError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.message === 'MODEL_HTTPS_REQUIRED' || /public HTTPS host/iu.test(error.message);
}

/** Fetch-shaped SDK transport with the existing DNS-pinned public HTTPS policy. */
export const publicModelFetch: typeof fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('MODEL_HTTPS_REQUIRED');
  // IP literals do not invoke Node's DNS lookup hook, so validate the origin too.
  await normalizePublicLlmBaseUrl(url.origin);
  const headers = new Headers(init?.headers);
  const response = await axios.request<ArrayBuffer>({
    url: url.toString(), method: init?.method ?? 'POST', data: init?.body,
    headers: Object.fromEntries(headers.entries()), httpsAgent: publicHttpsAgent(),
    proxy: false, maxRedirects: 0, validateStatus: () => true, responseType: 'arraybuffer',
    maxContentLength: 512_000, maxBodyLength: 512_000, timeout: 60_000,
    signal: init?.signal ?? undefined,
  });
  const responseHeaders = new Headers();
  for (const [key, value] of Object.entries(response.headers)) {
    if (typeof value === 'string') responseHeaders.set(key, value);
  }
  return new Response(response.data, { status: response.status, headers: responseHeaders });
};

/** One logical model step: SDK retries stay 0; only explicit pre-execution gateway HTTP statuses may backoff. */
@Injectable()
export class AiSdkModelAdapter {
  constructor(
    @Optional() @Inject('MODEL_STEP_FETCH') private readonly testFetch?: typeof fetch,
    @Optional() @Inject('MODEL_STEP_RETRY_OPTIONS') private readonly retryOptions?: ModelStepRetryOptions,
    @Optional() @Inject('MODEL_GATEWAY') gateway?: GatewayResilience,
  ) { this.gateway = gateway ?? (testFetch ? new GatewayResilience() : modelGateway); }

  private readonly gateway: GatewayResilience;

  private buildStepFetch(outerSignal?: AbortSignal): typeof fetch {
    const baseFetch = this.testFetch ?? publicModelFetch;
    const maxRetries = Math.min(2, Math.max(0, this.retryOptions?.maxRetries ?? 2));
    const baseDelayMs = Math.max(0, this.retryOptions?.retryBaseDelayMs ?? (this.testFetch ? 5 : 250));
    return async (input, init) => {
      const signals = [init?.signal, outerSignal].filter((item): item is AbortSignal => Boolean(item));
      const effectiveSignal = signals.length ? AbortSignal.any(signals) : undefined;
      const provider = new URL(input instanceof Request ? input.url : String(input)).origin;
      for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
        let response: Response;
        let lease: Awaited<ReturnType<typeof modelGateway.acquire>>;
        try {
          lease = await this.gateway.acquire(provider, effectiveSignal);
          response = await baseFetch(input, { ...init, signal: effectiveSignal });
        } catch (error) {
          lease?.finish('failure');
          if (error instanceof GatewayCircuitOpen) throw new ModelStepTransportError({ kind: 'upstream_unavailable', code: 'MODEL_CIRCUIT_OPEN' });
          if (error instanceof ModelStepTransportError || isPreSocketUrlError(error)) throw error;
          throw new ModelStepTransportError({ kind: 'transport_unknown', code: 'MODEL_TRANSPORT_UNKNOWN', cause: error });
        }
        if (response.status >= 200 && response.status < 300) { lease.finish('success'); return response; }
        lease.finish([429, 502, 503, 504].includes(response.status) ? 'failure' : 'neutral');
        if ([429, 502, 503, 504].includes(response.status)) {
          // An error status containing inference evidence is not a pre-execution rejection.
          let body: unknown;
          try { body = await response.clone().json(); } catch { /* Gateways may return plain error text. */ }
          if (body && typeof body === 'object' && ('usage' in body || 'choices' in body && Array.isArray(body.choices) && body.choices.length)) {
            await response.body?.cancel();
            throw new ModelStepTransportError({ kind: 'transport_unknown', code: 'MODEL_TRANSPORT_UNKNOWN', httpStatus: response.status });
          }
          const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'));
          if (attempt < maxRetries && !effectiveSignal?.aborted) {
            await response.body?.cancel();
            try { await sleepWithAbort(retryDelayMs(attempt, retryAfterMs, baseDelayMs), effectiveSignal); }
            catch (cause) { throw new ModelStepTransportError({ kind: 'transport_unknown', code: 'MODEL_TRANSPORT_UNKNOWN', cause }); }
            continue;
          }
          throw new ModelStepTransportError({
            kind: response.status === 429 ? 'rate_limited' : 'upstream_unavailable',
            code: response.status === 429 ? 'MODEL_RATE_LIMITED' : 'MODEL_UPSTREAM_UNAVAILABLE',
            httpStatus: response.status,
            retryAfterMs,
          });
        }
        if (response.status === 401 || response.status === 403) {
          throw new ModelStepTransportError({
            kind: 'pre_execution_rejected',
            code: 'MODEL_AUTH_FAILED',
            httpStatus: response.status,
          });
        }
        if ([400, 404, 405, 413, 422].includes(response.status)) {
          throw new ModelStepTransportError({
            kind: 'pre_execution_rejected',
            code: 'MODEL_BAD_REQUEST',
            httpStatus: response.status,
          });
        }
        throw new ModelStepTransportError({
          kind: 'transport_unknown',
          code: 'MODEL_TRANSPORT_UNKNOWN',
          httpStatus: response.status,
        });
      }
      throw new ModelStepTransportError({ kind: 'transport_unknown', code: 'MODEL_TRANSPORT_UNKNOWN' });
    };
  }

  async generate(request: ModelStepRequest, connection: ModelStepConnection, signal?: AbortSignal): Promise<ModelStepResult> {
    const tools: ToolSet = {};
    const names = new Set<string>();
    for (const raw of request.catalog.descriptors) {
      const descriptor = validateAgentToolDescriptor(raw);
      const alias = Object.keys(request.catalog.aliases).find(name => request.catalog.aliases[name] === descriptor.id);
      if (!alias || !/^[a-zA-Z0-9_-]{1,64}$/u.test(alias) || names.has(alias)) throw new Error('MODEL_TOOL_ALIAS_INVALID');
      names.add(alias);
      tools[alias] = { description: descriptor.description,
        inputSchema: jsonSchema(descriptor.inputSchema as JSONSchema7) };
    }
    const baseURL = this.testFetch ? connection.baseUrl : await normalizePublicLlmBaseUrl(connection.baseUrl);
    const provider = createOpenAICompatible({ name: 'controlled-runtime', baseURL, apiKey: connection.apiKey,
      fetch: this.buildStepFetch(signal) });
    const hasTools = !request.jsonActionMode && Object.keys(tools).length > 0;
    const messages = request.jsonActionMode ? jsonActionMessages(request) : request.messages;
    const systemIndexes = messages.flatMap((message, index) => message.role === 'system' ? [index] : []);
    const cacheBoundary = systemIndexes.at(-1);
    const preparedMessages = request.promptCaching && resolveModelCapabilities(request.model).supportsPromptCaching
      ? messages.map((message, index) => index === cacheBoundary
        ? { ...message, providerOptions: { ...message.providerOptions, openaiCompatible: { cache_control: { type: 'ephemeral' } } } } : message)
      : messages;
    let result: Awaited<ReturnType<typeof generateText>>;
    try {
      result = await generateText({ model: provider.chatModel(request.model),
        messages: preparedMessages,
        allowSystemInMessages: true,
        include: { responseBody: true },
        tools: request.jsonActionMode ? undefined : hasTools ? tools : undefined,
        ...(hasTools && request.toolChoice ? { toolChoice: request.toolChoice } : {}),
        maxRetries: 0, stopWhen: stepCountIs(1),
        abortSignal: signal, timeout: request.timeoutMs ?? 60_000,
        maxOutputTokens: request.maxOutputTokens ?? 4096 });
    } catch (error) {
      if (error instanceof ModelStepTransportError || isPreSocketUrlError(error)) throw error;
      if (error && typeof error === 'object' && 'cause' in error && error.cause instanceof ModelStepTransportError) {
        throw error.cause;
      }
      throw new ModelStepTransportError({ kind: 'transport_unknown', code: 'MODEL_TRANSPORT_UNKNOWN', cause: error });
    }
    const body = result.response.body as { usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number } } | undefined;
    const accounted = settleTokenUsage({ inputTokens: 1, maxOutputTokens: 1, reservedTokens: 2 }, body?.usage);
    const usage = accounted.known && body?.usage && 'input_tokens' in body.usage ? { inputTokens: accounted.inputTokens, outputTokens: accounted.outputTokens, totalTokens: accounted.chargedTokens } : body?.usage ? { inputTokens: body.usage.prompt_tokens, outputTokens: body.usage.completion_tokens,
      totalTokens: body.usage.total_tokens } : result.usage;
    const token = (value: number | undefined): number | null =>
      Number.isSafeInteger(value) && value >= 0 && value <= 1_000_000_000 ? value : null;
    const normalizedUsage = { inputTokens: token(usage.inputTokens), outputTokens: token(usage.outputTokens),
      totalTokens: token(usage.totalTokens) };
    if (usage.totalTokens === undefined && normalizedUsage.inputTokens !== null && normalizedUsage.outputTokens !== null) {
      normalizedUsage.totalTokens = token(normalizedUsage.inputTokens + normalizedUsage.outputTokens);
    }
    // Compatible providers sometimes use zero-filled placeholders. A request
    // containing messages cannot have zero input tokens; keep its charge unknown.
    const validUsage = normalizedUsage.inputTokens !== null && normalizedUsage.inputTokens > 0
      && (normalizedUsage.totalTokens === null || normalizedUsage.totalTokens >= normalizedUsage.inputTokens
        + (normalizedUsage.outputTokens ?? 0));
    return {
      text: result.text, finishReason: result.finishReason, providerRequestId: result.response.id ?? null,
      usage: validUsage ? { ...normalizedUsage,
        ...(accounted.cachedInputTokens !== undefined ? { cachedInputTokens: accounted.cachedInputTokens } : {}),
        ...(accounted.reasoningTokens !== undefined ? { reasoningTokens: accounted.reasoningTokens } : {}),
        ...(accounted.cacheCreationInputTokens !== undefined ? { cacheCreationInputTokens: accounted.cacheCreationInputTokens } : {}) } : null,
      toolCalls: result.toolCalls.map(call => {
        if (call.providerExecuted) throw new Error('MODEL_PROVIDER_EXECUTED_TOOL_FORBIDDEN');
        const toolId = request.catalog.aliases[call.toolName] ?? call.toolName;
        const args: unknown = call.input;
        if ('invalid' in call && call.invalid || !args || typeof args !== 'object' || Array.isArray(args)) {
          return { id: call.toolCallId, toolId, arguments: {}, invalid: true };
        }
        return { id: call.toolCallId, toolId, arguments: args as Record<string, unknown> };
      }),
    };
  }
}

import { Inject, Injectable, Optional } from '@nestjs/common';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { generateText, jsonSchema, stepCountIs } from 'ai';
import type { JSONSchema7, ToolSet } from 'ai';
import axios from 'axios';
import { Readable } from 'node:stream';
import { streamText } from 'ai';
import { MAX_BUFFERED_MODEL_BYTES, VisibleTextTiming, isJsonResponseMediaType, readBoundedResponseText, readGatewayErrorBody } from './model-stream';
import type { ModelStreamObserver } from './model-step.interface';
import { resolveModelCapabilities } from '../llm-budget/model-registry';
import { jsonActionMessages } from './model-step.messages';
import { settleTokenUsage } from '../llm-budget/llm-budget.rules';
import { isUnbilledGatewayRejection } from './gateway-response';
import { GatewayCircuitOpen, GatewayResilience, modelGateway, parseRetryAfterMs, retryDelayMs, sleepWithAbort } from './gateway-resilience';
import { normalizePublicLlmBaseUrl, publicHttpsAgent } from '../settings/settings-security';
import { validateAgentToolDescriptor } from '../../common/agent-contract';
import { ModelStepTransportError, modelStepResponseError, type ModelStepConnection, type ModelStepRequest, type ModelStepResult, type ModelStepUsage } from './model-step.interface';

export { ModelStepTransportError } from './model-step.interface';

export interface ModelStepRetryOptions {
  retryBaseDelayMs?: number;
  maxRetries?: number;
}


interface WireReceipt {
  id?: unknown; model?: unknown; usage?: unknown;
  choices?: Array<{ finish_reason?: string; message?: { refusal?: unknown }; delta?: { refusal?: unknown } }>;
}

function providerRefused(choice?: NonNullable<WireReceipt['choices']>[number]): boolean {
  const refusal = choice?.message?.refusal ?? choice?.delta?.refusal;
  return refusal != null && refusal !== '' || ['content_filter', 'content-filter', 'safety', 'refusal'].includes(choice?.finish_reason ?? '');
}

function validatedUsage(raw: unknown): ModelStepUsage | null {
  const usage = settleTokenUsage({ inputTokens: 1, maxOutputTokens: 1, reservedTokens: 2 }, raw);
  if (!usage.known) return null;
  const { inputTokens, outputTokens, chargedTokens, known: _known, ...details } = usage;
  return { inputTokens, outputTokens, totalTokens: chargedTokens, ...details };
}

function withTerminalOutcome(receipt: ModelStepResult, refused: boolean): ModelStepResult {
  const code = refused ? 'MODEL_OUTPUT_REJECTED' : modelStepResponseError(receipt);
  return code ? { ...receipt, responseErrorCode: code } : receipt;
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
    maxContentLength: MAX_BUFFERED_MODEL_BYTES, maxBodyLength: 512_000, timeout: 60_000,
    signal: init?.signal ?? undefined,
  });
  const responseHeaders = new Headers();
  for (const [key, value] of Object.entries(response.headers)) {
    if (typeof value === 'string') responseHeaders.set(key, value);
  }
  return new Response(response.data, { status: response.status, headers: responseHeaders });
};

/** DNS-pinned incremental transport: never buffer the entire upstream SSE response. */
export const publicModelStreamFetch: typeof fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('MODEL_HTTPS_REQUIRED');
  await normalizePublicLlmBaseUrl(url.origin);
  const response = await axios.request<Readable>({ url: url.toString(), method: init?.method ?? 'POST',
    data: init?.body, headers: Object.fromEntries(new Headers(init?.headers).entries()),
    httpsAgent: publicHttpsAgent(), proxy: false, maxRedirects: 0, validateStatus: () => true,
    responseType: 'stream', maxBodyLength: 512_000, timeout: 60_000, signal: init?.signal ?? undefined });
  const headers = new Headers();
  for (const [key, value] of Object.entries(response.headers)) if (typeof value === 'string') headers.set(key, value);
  return new Response(Readable.toWeb(response.data) as ReadableStream<Uint8Array>, { status: response.status, headers });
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

  private buildStepFetch(outerSignal?: AbortSignal, stream?: {
    queueMs: number; retryCount: number; beforeSend(): void;
    hold(lease: Awaited<ReturnType<GatewayResilience['acquire']>>): void;
  }): typeof fetch {
    const baseFetch = this.testFetch ?? (stream ? publicModelStreamFetch : publicModelFetch);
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
          const queuedAt = performance.now();
          try { lease = await this.gateway.acquire(provider, effectiveSignal); }
          finally { if (stream) { stream.queueMs += performance.now() - queuedAt; stream.retryCount = attempt; } }
          stream?.beforeSend();
          response = await baseFetch(input, { ...init, signal: effectiveSignal });
        } catch (error) {
          lease?.finish('failure');
          if (error instanceof GatewayCircuitOpen) throw new ModelStepTransportError({ kind: 'upstream_unavailable', code: 'MODEL_CIRCUIT_OPEN' });
          if (error instanceof ModelStepTransportError || isPreSocketUrlError(error)) throw error;
          throw new ModelStepTransportError({ kind: 'transport_unknown', code: 'MODEL_TRANSPORT_UNKNOWN', cause: error });
        }
        if (response.status >= 200 && response.status < 300) {
          if (stream) stream.hold(lease); else lease.finish('success');
          return response;
        }
        let body: unknown;
        try {
          const text = await readGatewayErrorBody(response.body, effectiveSignal);
          try { body = JSON.parse(text); } catch { body = text; }
        } catch (cause) {
          lease.finish(response.status >= 500 ? 'failure' : 'neutral');
          throw new ModelStepTransportError({ kind: 'transport_unknown', code: 'MODEL_TRANSPORT_UNKNOWN', httpStatus: response.status, cause });
        }
        lease.finish(response.status >= 500 ? 'failure' : 'neutral');
        if (!isUnbilledGatewayRejection(response.status, body)) {
          throw new ModelStepTransportError({ kind: 'transport_unknown', code: 'MODEL_TRANSPORT_UNKNOWN', httpStatus: response.status });
        }
        if ([429, 502, 503, 504].includes(response.status)) {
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

  async stream(request: ModelStepRequest, connection: ModelStepConnection, signal?: AbortSignal,
    observer?: ModelStreamObserver): Promise<ModelStepResult> {
    const transportAbort = new AbortController();
    signal = signal ? AbortSignal.any([signal, transportAbort.signal]) : transportAbort.signal;
    const tools: ToolSet = {};
    for (const raw of request.catalog.descriptors) {
      const descriptor = validateAgentToolDescriptor(raw);
      const alias = Object.keys(request.catalog.aliases).find(name => request.catalog.aliases[name] === descriptor.id);
      if (!alias || !/^[a-zA-Z0-9_-]{1,64}$/u.test(alias) || tools[alias]) throw new Error('MODEL_TOOL_ALIAS_INVALID');
      tools[alias] = { description: descriptor.description, inputSchema: jsonSchema(descriptor.inputSchema as JSONSchema7) };
    }
    const baseURL = this.testFetch ? connection.baseUrl : await normalizePublicLlmBaseUrl(connection.baseUrl);
    const timing = new VisibleTextTiming();
    let heldLease: Awaited<ReturnType<GatewayResilience['acquire']>> | undefined;
    let outcome: 'success' | 'failure' = 'failure';
    const gatewayTiming = { queueMs: 0, retryCount: 0, beforeSend: () => timing.dispatch(),
      hold: (lease: Awaited<ReturnType<GatewayResilience['acquire']>>) => { heldLease = lease; } };
    const send = this.buildStepFetch(signal, gatewayTiming);
    // streamText selects the SSE parser before dispatch. Switch only on our own
    // format signal, after the same response has passed the generate decoder.
    const bufferedComplete = new Error('MODEL_BUFFERED_RESPONSE_COMPLETE');
    let bufferedResult: ModelStepResult | undefined;
    const provider = createOpenAICompatible({ name: 'controlled-runtime', baseURL, apiKey: connection.apiKey,
      fetch: async (url, init) => {
        const response = await send(url, init);
        if (!isJsonResponseMediaType(response.headers.get('content-type'))) return response;
        const bodySignal = init?.signal ? AbortSignal.any([signal, init.signal]) : signal;
        bufferedResult = await this.generateWithFetch(request, connection, baseURL, async () => response, bodySignal);
        bodySignal.throwIfAborted();
        throw bufferedComplete;
      } });
    const messages = request.jsonActionMode ? jsonActionMessages(request) : request.messages;
    const cacheBoundary = messages.flatMap((message, index) => message.role === 'system' ? [index] : []).at(-1);
    const preparedMessages = request.promptCaching && resolveModelCapabilities(request.model).supportsPromptCaching
      ? messages.map((message, index) => index === cacheBoundary
        ? { ...message, providerOptions: { ...message.providerOptions, openaiCompatible: { cache_control: { type: 'ephemeral' } } } } : message)
      : messages;
    let refused = false;
    let mixedTokens = Boolean(request.jsonActionMode || observer?.outputTokenBasis !== 'visible_text'), outputTokens: number | null = null;
    try {
      signal?.throwIfAborted();
      const result = streamText({ model: provider.chatModel(request.model),
        messages: preparedMessages,
        allowSystemInMessages: true, tools: request.jsonActionMode || !Object.keys(tools).length ? undefined : tools,
        ...(request.toolChoice && !request.jsonActionMode && Object.keys(tools).length ? { toolChoice: request.toolChoice } : {}),
        includeRawChunks: true,
        onError: () => { /* The fullStream error is handled below without logging private provider data. */ },
        maxRetries: 0, stopWhen: stepCountIs(1), abortSignal: signal,
        timeout: request.timeoutMs ?? 60_000, maxOutputTokens: request.maxOutputTokens ?? 4096 });
      for await (const part of result.fullStream) {
        signal?.throwIfAborted();
        if (part.type === 'error') {
          if (part.error === bufferedComplete && bufferedResult) {
            outcome = 'success';
            return bufferedResult;
          }
          throw part.error;
        }
        if (part.type === 'abort') throw new Error('MODEL_STREAM_ABORTED');
        if (part.type === 'raw') refused ||= providerRefused((part.rawValue as WireReceipt | null)?.choices?.[0]);
        if (!refused && part.type === 'text-delta') {
          const visible = observer?.onText ? await observer.onText(part.text) : part.text;
          timing.visible(typeof visible === 'string' ? visible : '');
        }
        if (part.type === 'reasoning-delta' || part.type === 'tool-call') mixedTokens = true;
      }
      const flushed = await observer?.flush?.();
      signal?.throwIfAborted();
      timing.visible(typeof flushed === 'string' ? flushed : '');
      const [usage, calls, text, finishReason, response] = await Promise.all([
        result.usage, result.toolCalls, result.text, result.finishReason, result.response]);
      signal?.throwIfAborted();
      const normalized = validatedUsage(usage.raw);
      outputTokens = normalized?.outputTokens ?? null;
      if (usage.outputTokenDetails?.reasoningTokens || normalized?.reasoningTokens) mixedTokens = true;
      outcome = 'success';
      return withTerminalOutcome({ text, finishReason, providerRequestId: response.id ?? null, reportedModel: response.modelId,
        usage: normalized,
        toolCalls: calls.map(call => {
          if (call.providerExecuted) throw new Error('MODEL_PROVIDER_EXECUTED_TOOL_FORBIDDEN');
          const args: unknown = call.input;
          if ('invalid' in call && call.invalid || !args || typeof args !== 'object' || Array.isArray(args)) {
            return { id: call.toolCallId, toolId: request.catalog.aliases[call.toolName] ?? call.toolName, arguments: {}, invalid: true };
          }
          return { id: call.toolCallId, toolId: request.catalog.aliases[call.toolName] ?? call.toolName, arguments: args as Record<string, unknown> };
        }) }, refused);
    } catch (error) {
      if (error instanceof ModelStepTransportError || isPreSocketUrlError(error)) throw error;
      if (error && typeof error === 'object' && 'cause' in error && error.cause instanceof ModelStepTransportError) throw error.cause;
      throw new ModelStepTransportError({ kind: 'transport_unknown', code: 'MODEL_TRANSPORT_UNKNOWN', cause: error });
    } finally {
      transportAbort.abort();
      heldLease?.finish(outcome);
      try { observer?.onTiming?.({ ...timing.finish(outputTokens, !mixedTokens, gatewayTiming.retryCount), queueMs: gatewayTiming.queueMs }); }
      catch { /* Observation cannot change the completed response receipt. */ }
      try { await observer?.reset?.(); } catch { /* Preview cleanup cannot replace the model receipt. */ }
    }
  }

  async generate(request: ModelStepRequest, connection: ModelStepConnection, signal?: AbortSignal): Promise<ModelStepResult> {
    const baseURL = this.testFetch ? connection.baseUrl : await normalizePublicLlmBaseUrl(connection.baseUrl);
    return this.generateWithFetch(request, connection, baseURL, this.buildStepFetch(signal), signal);
  }

  private async generateWithFetch(request: ModelStepRequest, connection: ModelStepConnection, baseURL: string,
    fetchResponse: typeof fetch, signal?: AbortSignal): Promise<ModelStepResult> {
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
    // Keep the complete, bounded wire text until schema validation has finished. A
    // rejected choice can still contain independently verifiable billing evidence.
    let receivedBody: string | undefined;
    const provider = createOpenAICompatible({ name: 'controlled-runtime', baseURL, apiKey: connection.apiKey,
      fetch: async (url, init) => {
        const response = await fetchResponse(url, init);
        receivedBody = await readBoundedResponseText(response.body, MAX_BUFFERED_MODEL_BYTES, init?.signal ?? signal);
        return new Response(receivedBody, { status: response.status, headers: response.headers });
      } });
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
      if (receivedBody !== undefined && !signal?.aborted) {
        let body: WireReceipt | null = null;
        try { body = JSON.parse(receivedBody); } catch { /* Incomplete JSON cannot establish usage. */ }
        const usage = validatedUsage(body?.usage);
        if (usage) return { text: '', toolCalls: [], finishReason: 'error', usage,
          responseErrorCode: providerRefused(body?.choices?.[0]) ? 'MODEL_OUTPUT_REJECTED' : 'MODEL_RESPONSE_INVALID',
          providerRequestId: typeof body.id === 'string' ? body.id : null,
          ...(typeof body.model === 'string' ? { reportedModel: body.model } : {}) };
      }
      if (error instanceof ModelStepTransportError || isPreSocketUrlError(error)) throw error;
      if (error && typeof error === 'object' && 'cause' in error && error.cause instanceof ModelStepTransportError) {
        throw error.cause;
      }
      throw new ModelStepTransportError({ kind: 'transport_unknown', code: 'MODEL_TRANSPORT_UNKNOWN', cause: error });
    }
    const body = result.response.body as WireReceipt | undefined;
    const usage = validatedUsage(body?.usage);
    // Keep the reported completion count separate from a larger billed total.
    if (usage && body?.usage && typeof body.usage === 'object' && 'prompt_tokens' in body.usage && 'completion_tokens' in body.usage
      && typeof body.usage.completion_tokens === 'number') usage.outputTokens = body.usage.completion_tokens;
    return withTerminalOutcome({
      text: result.text, finishReason: result.finishReason, providerRequestId: result.response.id ?? null, reportedModel: result.response.modelId,
      usage,
      toolCalls: result.toolCalls.map(call => {
        if (call.providerExecuted) throw new Error('MODEL_PROVIDER_EXECUTED_TOOL_FORBIDDEN');
        const toolId = request.catalog.aliases[call.toolName] ?? call.toolName;
        const args: unknown = call.input;
        if ('invalid' in call && call.invalid || !args || typeof args !== 'object' || Array.isArray(args)) {
          return { id: call.toolCallId, toolId, arguments: {}, invalid: true };
        }
        return { id: call.toolCallId, toolId, arguments: args as Record<string, unknown> };
      }),
    }, providerRefused(body?.choices?.[0]));
  }
}

import { z } from 'zod';
import { PublicJsonStream } from './public-json-stream';
import { settleTokenUsage } from '../llm-budget/llm-budget.rules';
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import axios from 'axios';
import { AiSdkModelAdapter } from './ai-sdk-model.adapter';
import { LlmService } from './llm.service';
import { GatewayResilience, GatewayCircuitOpen, modelGateway } from './gateway-resilience';
import type { ModelStepRequest } from './model-step.interface';
import type { StreamTiming } from './model-stream';

const frame = (data: unknown) => `data: ${JSON.stringify(data)}\n\n`;
const chunk = (delta: object, finish_reason: string | null = null) => ({ id: 'receipt', model: 'reported-fixture', created: 1, choices: [{ index: 0, delta, finish_reason }] });
const final = frame(chunk({ content: 'final' }, 'stop')) + frame({ choices: [], usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 } }) + 'data: [DONE]\n\n';
function request(model = 'gpt-4.1'): ModelStepRequest { return { owner: 'fixture-owner', connectionId: 'fixture', connectionRevision: 1,
  model, messages: [{ role: 'system', content: 'Stable protocol' }, { role: 'user', content: 'Fixture question' }], promptCaching: true,
  catalog: { catalogVersionId: 'fixture', schemaHash: 'a'.repeat(64), aliases: {}, descriptors: [], connectionRevisions: {} } }; }
const limits = { concurrency: 1, burst: 100, requestsPerSecond: 1000, failureThreshold: 2, cooldownMs: 1000 };
const connection = { baseUrl: 'https://stream-fixture.invalid/v1', apiKey: 'test-only' };
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(predicate: () => boolean) { const end = Date.now() + 3000; while (!predicate() && Date.now() < end) await pause(5); assert.ok(predicate(), 'fixture condition timed out'); }

test('SDK and LlmService share admission; response headers never release a live stream slot', async () => {
  const origin = `https://shared-${randomUUID()}.invalid`, held = [];
  for (let i = 0; i < 8; i++) held.push(await modelGateway.acquire(origin));
  const original = axios.post, entered: string[] = [], finish = new Map<string, () => void>();
  const timings: StreamTiming[] = [];
  const settlements: unknown[] = [];
  try {
    const adapter = new AiSdkModelAdapter(async () => {
      entered.push('sdk');
      return new Response(new ReadableStream({ start(controller) {
        controller.enqueue(new TextEncoder().encode(frame(chunk({ content: 'first' }))));
        finish.set('sdk', () => { controller.enqueue(new TextEncoder().encode(final)); controller.close(); });
      } }), { headers: { 'content-type': 'text/event-stream' } });
    }, { maxRetries: 0 }, modelGateway);
    axios.post = (async () => {
      entered.push('llm');
      const body = new Readable({ read() {} });
      body.push(frame(chunk({ content: 'first' })));
      finish.set('llm', () => { body.push(final); body.push(null); });
      return { status: 200, data: body };
    }) as never;
    const llm = new LlmService({ getLlmConfig: async () => ({ source: 'environment', baseUrl: origin + '/v1', apiKey: 'fake', fastModel: 'gpt-4.1', slowModel: 'gpt-4.1' }) } as never,
      { reserve: async () => ({ id: randomUUID(), maxOutputTokens: 100 }), settle: async (_o: string, _id: string, usage: unknown) => {
        settlements.push(usage); return { known: true, inputTokens: 20, outputTokens: 5, chargedTokens: 25 };
      } } as never);
    const sdk = adapter.stream(request(), { ...connection, baseUrl: origin + '/v1' }, undefined, { onText: async text => text, onTiming: value => timings.push(value) });
    const plain = llm.chatFast([{ role: 'user', content: 'fixture' }], 'fixture-owner', { route: { mode: 'api' }, streamObserver: { onText: async text => text } });
    await pause(70); assert.deepEqual(entered, []);
    held.pop()!.finish('neutral');
    await until(() => entered.length === 1);
    await pause(70); assert.equal(entered.length, 1, 'the other gateway cannot enter after headers or first text');
    finish.get(entered[0])!();
    await until(() => entered.length === 2); finish.get(entered[1])!();
    await Promise.all([sdk, plain]);
    assert.ok(timings[0].queueMs >= 50); assert.equal(timings[0].retryCount, 0);
    assert.equal(settlements.length, 1);
  } finally { for (const lease of held) lease.finish('neutral'); axios.post = original; }
});

test('SDK safe retry preserves cache write/read/reasoning usage, tool events, prefix hint and actual retryCount', async () => {
  const gateway = new GatewayResilience(limits); let sends = 0; let measured: StreamTiming;
  const adapter = new AiSdkModelAdapter(async (_url, init) => {
    sends++;
    if (sends === 1) return Response.json({ error: 'busy' }, { status: 503 });
    const body = JSON.parse(String(init?.body));
    assert.deepEqual(body.messages[0].cache_control, { type: 'ephemeral' });
    const tool = { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name: 'lookup', arguments: '{"ticker":"TEST"}' } }] };
    return new Response(frame(chunk(tool, 'tool_calls')) + frame({ choices: [], usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25,
      prompt_tokens_details: { cached_tokens: 6 }, cache_creation_input_tokens: 4, completion_tokens_details: { reasoning_tokens: 2 } } }) + 'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } });
  }, { retryBaseDelayMs: 0 }, gateway);
  const input = request();
  input.catalog.aliases = { lookup: 'owned-tool' };
  input.catalog.descriptors = [{ id: 'owned-tool', name: 'lookup', connectionId: null, catalogVersionId: 'fixture', schemaHash: 'a'.repeat(64),
    description: 'Fixture read', inputSchema: { type: 'object', properties: { ticker: { type: 'string' } }, required: ['ticker'], additionalProperties: false },
    effect: 'read', dataClasses: ['public'], timeoutMs: 1000, maxOutputBytes: 1000, supportsCancellation: false, supportsStatusLookup: false, remoteIdempotency: 'unsupported' }];
  const result = await adapter.stream(input, connection, undefined, { outputTokenBasis: 'visible_text', onTiming: value => { measured = value; } });
  assert.equal(sends, 2); assert.equal(measured.retryCount, 1); assert.equal(measured.tpotMs, null);
  assert.deepEqual(result.toolCalls, [{ id: 'call-1', toolId: 'owned-tool', arguments: { ticker: 'TEST' } }]);
  assert.deepEqual(result.usage, { inputTokens: 20, outputTokens: 5, totalTokens: 25, cachedInputTokens: 6, cacheCreationInputTokens: 4, reasoningTokens: 2 });
});

test('SDK midstream consumer cancellation releases the slot, opens the circuit and never repeats paid work', async () => {
  const gateway = new GatewayResilience({ ...limits, failureThreshold: 1 }); let sends = 0, cancelled = false;
  const adapter = new AiSdkModelAdapter(async (_url, init) => {
    sends++; init?.signal?.addEventListener('abort', () => { cancelled = true; }, { once: true });
    return new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(frame(chunk({ content: 'first' })))); } }),
      { headers: { 'content-type': 'text/event-stream' } });
  }, undefined, gateway);
  await assert.rejects(adapter.stream(request(), connection, undefined, { onText: async () => { throw new Error('authority revoked'); } }));
  assert.equal(sends, 1); assert.equal(cancelled, true);
  await assert.rejects(gateway.acquire(new URL(connection.baseUrl).origin), GatewayCircuitOpen);
});

test('midstream errors with misleading preconnect codes cannot authorize Llm fallback', async () => {
  const original = axios.post; let sends = 0;
  const settlements: unknown[] = [];
  try {
    axios.post = (async () => { sends++; return { status: 200, data: Readable.from((async function* () {
      yield Buffer.from(frame(chunk({ content: 'already charged' })));
      throw Object.assign(new Error('late failure'), { code: 'ENOTFOUND' });
    })()) }; }) as never;
    const llm = new LlmService({ getLlmConfig: async () => ({ source: 'environment', baseUrl: 'https://late-error.invalid/v1', apiKey: 'fake', fastModel: 'fixture', slowModel: 'fixture' }) } as never,
      { reserve: async () => ({ id: 'fixture', maxOutputTokens: 100 }), settle: async (_o: string, _id: string, usage: unknown, failed: boolean) => { settlements.push({ usage, failed }); return {}; } } as never);
    await assert.rejects(llm.chatFast([{ role: 'user', content: 'fixture' }], 'owner', { route: { mode: 'api' },
      fallbackConnectionIds: ['other'], streamObserver: { onText: async text => text } }));
    assert.equal(sends, 1); assert.deepEqual(settlements, [{ usage: undefined, failed: true }]);
  } finally { axios.post = original; }
});


test('strict Zod decoding and cache settlement survive raw SSE with one charged inference after safe rejection', async () => {
  const original = axios.post; let sends = 0, reserves = 0;
  const settlements: Array<{ known: boolean; inputTokens: number }> = [], spans: Array<Record<string, unknown>> = [];
  const projector = new PublicJsonStream();
  try {
    axios.post = (async (_url: unknown, rawBody: unknown) => {
      sends++;
      z.object({ stream: z.literal(true), response_format: z.object({ type: z.literal('json_schema') }) }).parse(rawBody);
      if (sends === 1) return { status: 503, data: Readable.from(['{"error":"busy"}']), headers: { 'retry-after': '0' } };
      return { status: 200, data: Readable.from([frame(chunk({ content: '{"content":"public final"}' }, 'stop')),
        frame({ choices: [], usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25,
          prompt_tokens_details: { cached_tokens: 6 }, cache_creation_input_tokens: 4, completion_tokens_details: { reasoning_tokens: 2 } } }), 'data: [DONE]\n\n'].map(value => Buffer.from(value))) };
    }) as never;
    const llm = new LlmService({ getLlmConfig: async () => ({ source: 'environment', baseUrl: 'https://strict-stream.invalid/v1', apiKey: 'fake', fastModel: 'gpt-4.1', slowModel: 'gpt-4.1' }) } as never,
      { reserve: async () => ({ id: 'reservation-' + ++reserves, maxOutputTokens: 100 }),
        settle: async (_owner: string, _id: string, usage: unknown, failed: boolean) => {
          const zero = failed && usage && typeof usage === 'object' && 'prompt_tokens' in usage && usage.prompt_tokens === 0;
          const result = zero ? { known: true, inputTokens: 0, outputTokens: 0, chargedTokens: 0 }
            : settleTokenUsage({ inputTokens: 100, maxOutputTokens: 100, reservedTokens: 200 }, failed ? undefined : usage);
          settlements.push(result); return result;
        } } as never, undefined, { recordSpan: (_owner: string, span: Record<string, unknown>) => spans.push(span) } as never);
    const result = await llm.chatFastJSON([{ role: 'user', content: 'fixture' }], 'owner', { route: { mode: 'api' },
      structuredOutput: { name: 'streamed_content', schema: z.strictObject({ content: z.string() }), repair: true },
      streamObserver: { onText: async text => projector.push(text) } });
    assert.deepEqual(result.data, { content: 'public final' }); assert.equal(sends, 2);
    assert.equal(settlements.filter(usage => usage.inputTokens > 0).length, 1);
    const attempt = spans.findLast(span => span.name === 'model-attempt');
    assert.equal(attempt.retryCount, 1); assert.equal(attempt.cachedInputTokens, 6); assert.ok(Number(attempt.queueMs) >= 0);
    assert.ok(Number(attempt.ttftMs) >= 0); assert.equal(attempt.tpotMs, null);
  } finally { axios.post = original; }
});

test('external cancellation aborts a stalled SDK stream and immediately releases admission without retry', async () => {
  const gateway = new GatewayResilience(limits), abort = new AbortController(); let sends = 0;
  let first: () => void;
  const visible = new Promise<void>(resolve => { first = resolve; });
  const adapter = new AiSdkModelAdapter(async (_url, init) => {
    sends++;
    return new Response(new ReadableStream({ start(controller) {
      controller.enqueue(new TextEncoder().encode(frame(chunk({ content: 'first' }))));
      init?.signal?.addEventListener('abort', () => controller.error(new Error('fixture abort')), { once: true });
    } }), { headers: { 'content-type': 'text/event-stream' } });
  }, undefined, gateway);
  const work = adapter.stream(request(), connection, abort.signal, { onText: async text => { first(); return text; } });
  const rejected = assert.rejects(work);
  await visible; abort.abort(); await rejected;
  assert.equal(sends, 1);
  const next = await gateway.acquire(new URL(connection.baseUrl).origin); next.finish('neutral');
});


test('all SDK HTTP error statuses retain inference evidence instead of authorizing zero settlement', async () => {
  for (const status of [400, 401, 403, 422, 429, 503]) {
    let sends = 0;
    const adapter = new AiSdkModelAdapter(async () => {
      sends++;
      return new Response(frame(chunk({ content: 'paid partial' })), { status });
    });
    await assert.rejects(adapter.stream(request(), connection), error => error instanceof Error && 'kind' in error && error.kind === 'transport_unknown');
    assert.equal(sends, 1, `HTTP ${status} inference evidence cannot authorize replay or zero release`);
  }
});

test('ordinary 503 SSE evidence never retries/falls back and stays charged', async () => {
  const original = axios.post; let sends = 0;
  const settlements: unknown[] = [];
  try {
    axios.post = (async () => { sends++; return { status: 503, data: frame(chunk({ content: 'paid SSE body' })), headers: {} }; }) as never;
    const llm = new LlmService({ getLlmConfig: async () => ({ source: 'environment', baseUrl: 'https://nonstream-evidence.invalid/v1', apiKey: 'fake', fastModel: 'fixture', slowModel: 'fixture' }) } as never,
      { reserve: async () => ({ id: 'fixture', maxOutputTokens: 100 }), settle: async (_o: string, _id: string, usage: unknown, failed: boolean) => { settlements.push({ usage, failed }); return {}; } } as never);
    await assert.rejects(llm.chatFast([{ role: 'user', content: 'fixture' }], 'owner', { route: { mode: 'api' }, fallbackConnectionIds: ['other'] }));
    assert.equal(sends, 1); assert.deepEqual(settlements, [{ usage: undefined, failed: true }]);
  } finally { axios.post = original; }
});

test('cancellation during settlement or a private receipt prevents result delivery after the known charge', async () => {
  const original = axios.post;
  try {
    for (const stage of ['settlement', 'receipt']) {
      const abort = new AbortController(); let sends = 0, settled = 0;
      axios.post = (async () => { sends++; return { status: 200, data: { model: 'fixture', choices: [{ message: { content: '{"ok":true}' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } } }; }) as never;
      const llm = new LlmService({ getLlmConfig: async () => ({ source: 'environment', baseUrl: `https://cancel-${stage}.invalid/v1`, apiKey: 'fake', fastModel: 'fixture', slowModel: 'fixture' }) } as never,
        { reserve: async () => ({ id: 'fixture', maxOutputTokens: 100 }), settle: async () => {
          settled++; if (stage === 'settlement') abort.abort(); return { known: true, inputTokens: 10, outputTokens: 5, chargedTokens: 15 };
        } } as never);
      await assert.rejects(llm.chatFastJSON([{ role: 'user', content: 'fixture' }], 'owner', { route: { mode: 'api' }, signal: abort.signal,
        onResponseReceived: async () => { if (stage === 'receipt') abort.abort(); } }));
      assert.equal(sends, 1); assert.equal(settled, 1, 'cancellation never rolls back or repeats the completed charge');
    }
  } finally { axios.post = original; }
});

test('cancellation during final public flush never returns a completed SDK result', async () => {
  const abort = new AbortController(); let sends = 0;
  const adapter = new AiSdkModelAdapter(async () => { sends++; return new Response(final, { headers: { 'content-type': 'text/event-stream' } }); });
  await assert.rejects(adapter.stream(request(), connection, abort.signal, { onText: async text => text, flush: async () => { abort.abort(); } }));
  assert.equal(sends, 1);
});

test('ambiguous streaming rejection bodies never permit retry or zero-cost settlement', async () => {
  const original = axios.post;
  try {
    for (const body of ['busy', '<html>timeout</html>', '{"error":', '{"partial_result":"paid"}']) {
      let sends = 0;
      const adapter = new AiSdkModelAdapter(async () => { sends++; return new Response(body, { status: 503 }); });
      await assert.rejects(adapter.stream(request(), connection), error => error instanceof Error && 'kind' in error && error.kind === 'transport_unknown');
      assert.equal(sends, 1);
      sends = 0;
      const settlements: unknown[] = [];
      axios.post = (async () => { sends++; return { status: 503, data: Readable.from([body]), headers: {} }; }) as never;
      const llm = new LlmService({ getLlmConfig: async () => ({ source: 'environment', baseUrl: `https://ambiguous-${randomUUID()}.invalid/v1`, apiKey: 'fake', fastModel: 'fixture' }) } as never,
        { reserve: async () => ({ id: 'reservation', maxOutputTokens: 100 }), settle: async (_owner: string, _id: string, usage: unknown) => { settlements.push(usage); return {}; } } as never);
      await assert.rejects(llm.chatFast([{ role: 'user', content: 'fixture' }], 'owner', { route: { mode: 'api' }, streamObserver: {} }));
      assert.equal(sends, 1); assert.deepEqual(settlements, [undefined]);
    }
  } finally { axios.post = original; }
});

test('streamed refusal keeps its charged private error receipt and never delivers JSON success', async () => {
  const original = axios.post;
  try {
    for (const reason of ['stop', 'content_filter']) {
      let sends = 0, executed = 0, settled = 0;
      const receipts: Array<{ responseErrorCode?: string; totalTokens: number }> = [];
      axios.post = (async () => { sends++; return { status: 200, data: Readable.from([
        frame(chunk({ content: '{"answer":"wait"}', ...(reason === 'stop' ? { refusal: 'denied' } : {}) }, reason)),
        'data: [DONE]\n\n',
      ].map(value => Buffer.from(value))) }; }) as never;
      const llm = new LlmService({ getLlmConfig: async () => ({ source: 'environment', baseUrl: `https://refusal-${randomUUID()}.invalid/v1`, apiKey: 'fake', fastModel: 'fixture' }) } as never,
        { reserve: async () => ({ id: 'reservation', maxOutputTokens: 100 }), settle: async () => { settled++; return { known: true, inputTokens: 10, outputTokens: 2, chargedTokens: 12 }; } } as never);
      await assert.rejects(llm.chatFastJSON([{ role: 'user', content: 'fixture' }], 'owner', { route: { mode: 'api' }, streamObserver: {},
        structuredOutput: { name: 'decision', schema: z.object({ answer: z.string() }), repair: true },
        onExecuted: () => { executed++; }, onResponseReceived: async receipt => { receipts.push(receipt); },
      }), /LLM_OUTPUT_REJECTED/);
      assert.equal(sends, 1); assert.equal(settled, 1); assert.equal(executed, 0);
      assert.equal(receipts.length, 1); assert.equal(receipts[0].totalTokens, 12); assert.equal(receipts[0].responseErrorCode, 'LLM_OUTPUT_REJECTED');
    }
  } finally { axios.post = original; }
});

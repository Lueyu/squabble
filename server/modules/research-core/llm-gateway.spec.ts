import 'reflect-metadata';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import axios, { type InternalAxiosRequestConfig } from 'axios';
import { z } from 'zod';
import { LlmService, type GatewayTiming } from './llm.service';
import { modelGateway, sleepWithAbort } from './gateway-resilience';
import { AiSdkModelAdapter } from './ai-sdk-model.adapter';
import { resolveModelCapabilities } from '../llm-budget/model-registry';
import { settleTokenUsage } from '../llm-budget/llm-budget.rules';
import { structuredOutputInstruction } from './structured-output';
import { CouncilWorkflowExecutor } from '../council/council.workflow-executor';
import { CouncilStreamService } from '../council/council-stream.service';

const messages = [{ role: 'user' as const, content: 'Offline fixture only' }];
let fixtureId = 0;
function fixture(model = 'unknown-offline-model') {
  const origin = `https://fixture-${fixtureId++}.invalid`;
  const reservations: Array<{ id: string; taskId: string; purpose: string; model: string; providerBaseUrl?: string }> = [];
  const settlements: Array<{ id: string; usage: unknown; failed: boolean }> = [];
  const spans: Array<Record<string, unknown>> = [];
  const settings = { getLlmConfig: async (_owner: string, connectionId?: string) => ({
    source: 'environment', baseUrl: `${origin}/${connectionId ?? 'primary'}/v1`, apiKey: 'fixture-secret',
    fastModel: connectionId === 'incompatible' ? 'unknown-offline-model' : model, slowModel: connectionId === 'incompatible' ? 'unknown-offline-model' : model,
  }) };
  const budgets = {
    reserve: async (_owner: string, input: { taskId: string; purpose: string; model: string }, beforeDispatch?: () => Promise<void>) => {
      await beforeDispatch?.();
      const reservation = { id: `reservation-${reservations.length}`, ...input, maxOutputTokens: 100 };
      reservations.push(reservation);
      return reservation;
    },
    settle: async (_owner: string, id: string, usage: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number }, failed = false) => {
      settlements.push({ id, usage, failed });
      return { known: Boolean(usage), inputTokens: usage?.prompt_tokens ?? 30,
        outputTokens: usage?.completion_tokens ?? 100, chargedTokens: usage?.total_tokens ?? 130 };
    },
  };
  const service = new LlmService(settings as never, budgets as never, undefined,
    { recordSpan: (_owner: string, span: Record<string, unknown>) => spans.push(span) } as never);
  return { origin, service, reservations, settlements, spans, budgets, settings };
}

function response(config: InternalAxiosRequestConfig, content = '{"answer":"wait"}', status = 200) {
  return { config, headers: {}, status, statusText: '', data: status === 200 ? {
    model: 'observed-fixture', choices: [{ message: { content }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12, prompt_tokens_details: { cached_tokens: 4 } },
  } : {} };
}

test('timeout/reset/write/unknown transport failures stay charged and never retry or fallback', async () => {
  const original = axios.defaults.adapter;
  try {
    for (const code of ['ETIMEDOUT', 'ECONNABORTED', 'ECONNRESET', 'EPIPE', 'UNKNOWN']) {
      const f = fixture(); let calls = 0;
      axios.defaults.adapter = async () => { calls++; throw new axios.AxiosError('private-provider-payload', code); };
      await assert.rejects(f.service.chatFast(messages, 'owner', { fallbackConnectionIds: ['fallback'] }), error => {
        assert.doesNotMatch(String(error), /private-provider-payload|fixture-secret/); return true;
      });
      assert.equal(calls, 1); assert.equal(f.reservations.length, 1);
      assert.deepEqual(f.settlements, [{ id: 'reservation-0', usage: undefined, failed: true }]);
      assert.equal(f.spans.find(span => span.name === 'model-attempt' && span.completedAt)?.status, 'unknown');
    }
  } finally { axios.defaults.adapter = original; }
});

test('pre-dispatch abort creates no reservation, in-flight abort reaches axios and keeps unknown charge', async () => {
  const original = axios.defaults.adapter;
  try {
    const f = fixture(); const controller = new AbortController();
    controller.abort();
    await assert.rejects(f.service.chatFast(messages, 'owner', { signal: controller.signal }));
    assert.equal(f.reservations.length, 0);
    const active = new AbortController(); let sends = 0;
    axios.defaults.adapter = config => new Promise((_resolve, reject) => {
      sends++;
      config.signal.addEventListener('abort', () => reject(new axios.CanceledError()), { once: true });
      active.abort();
    });
    await assert.rejects(f.service.chatFast(messages, 'owner', { signal: active.signal, fallbackConnectionIds: ['fallback'] }), /cancelled/);
    assert.equal(sends, 1);
    assert.equal(f.settlements[0].usage, undefined);
  } finally { axios.defaults.adapter = original; }
});

test('live shouldContinue cancels the active transport without waiting for a retry', async () => {
  const original = axios.defaults.adapter;
  try {
    const f = fixture(); let active = true; let sends = 0;
    axios.defaults.adapter = config => new Promise((_resolve, reject) => {
      sends++; active = false;
      config.signal.addEventListener('abort', () => reject(new axios.CanceledError()), { once: true });
    });
    await assert.rejects(f.service.chatFast(messages, 'owner', { shouldContinue: async () => active }), /cancelled/);
    assert.equal(sends, 1); assert.equal(f.settlements[0].failed, true); assert.equal(f.settlements[0].usage, undefined);
  } finally { axios.defaults.adapter = original; }
});

test('unbilled HTTP and DNS rejection permit bounded retries and explicitly configured fallback', async () => {
  const original = axios.defaults.adapter;
  try {
    const f = fixture(); const urls: string[] = []; const timings: GatewayTiming[] = [];
    axios.defaults.adapter = async config => { urls.push(config.url); return response(config, undefined, config.url.includes('/primary/') ? 503 : 200); };
    assert.equal((await f.service.chatFast(messages, 'owner', { retryPolicy: 'none', fallbackConnectionIds: ['fallback'], onGatewayTiming: timing => timings.push(timing) })).content, '{"answer":"wait"}');
    assert.equal(urls.length, 2);
    assert.deepEqual(f.settlements[0].usage, { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 });
    assert.equal(f.settlements[1].failed, false);
    assert.equal(new Set(f.reservations.map(row => row.taskId)).size, 1);
    assert.deepEqual(timings.map(timing => timing.retryCount), [0, 1]);
    const dns = fixture(); let calls = 0;
    axios.defaults.adapter = async config => { calls++; if (calls === 1) throw new axios.AxiosError('dns', 'ENOTFOUND'); return response(config); };
    await dns.service.chatFast(messages, 'owner');
    assert.equal(calls, 2); assert.equal(dns.reservations.length, 2);
  } finally { axios.defaults.adapter = original; }
});

test('HTTP rejection carrying completion or usage is unknown, never fallback', async () => {
  const original = axios.defaults.adapter;
  try {
    const f = fixture(); let calls = 0;
    axios.defaults.adapter = async config => { calls++; return { ...response(config), status: 503 }; };
    await assert.rejects(f.service.chatFast(messages, 'owner', { fallbackConnectionIds: ['fallback'] }));
    assert.equal(calls, 1); assert.equal(f.settlements[0].usage, undefined);
  } finally { axios.defaults.adapter = original; }
});

test('budget/dispatch failures do not send or fallback; callbacks cannot replay a completion', async () => {
  const original = axios.defaults.adapter;
  try {
    const f = fixture(); let sends = 0;
    axios.defaults.adapter = async config => { sends++; return response(config); };
    await assert.rejects(f.service.chatFast(messages, 'owner', { fallbackConnectionIds: ['fallback'], onDispatch: async () => {
      throw Object.assign(new Error('database guard'), { code: 'ENOTFOUND' });
    } }), /database guard/);
    assert.equal(sends, 0);
    await f.service.chatFast(messages, 'owner', { onGatewayTiming: () => { throw new Error('timing observer'); } });
    assert.equal(sends, 1);
  } finally { axios.defaults.adapter = original; }
});

test('actual gpt-4.1 registry capability sends strict Zod schema and successful token-free validation', async () => {
  assert.equal(resolveModelCapabilities('gpt-4.1').supportsJsonSchema, true);
  const original = axios.defaults.adapter;
  try {
    const f = fixture('gpt-4.1'); const timings: GatewayTiming[] = [];
    axios.defaults.adapter = async config => {
      const body = JSON.parse(String(config.data));
      assert.equal(body.model, 'gpt-4.1');
      assert.equal(body.response_format.type, 'json_schema');
      const result = response(config);
      result.data.model = 'gpt-4.1';
      return result;
    };
    const result = await f.service.chatFastJSON(messages, 'owner', { structuredOutput: {
      name: 'decision', schema: z.object({ answer: z.string() }).strict(), repair: true,
    }, onGatewayTiming: timing => timings.push(timing) });
    assert.deepEqual(result.data, { answer: 'wait' });
    assert.equal(timings.length, 1); assert.equal(timings[0].cachedInputTokens, 4);
    assert.ok(timings[0].totalMs >= timings[0].queueMs + timings[0].guardMs + timings[0].assembleMs);
    const validation = f.spans.filter(span => span.name === 'model-schema-validation');
    assert.equal(validation.length, 1);
    assert.equal(validation[0].kind, 'task'); assert.equal(validation[0].model, 'gpt-4.1');
    assert.equal(validation[0].provider, f.origin); assert.equal(validation[0].errorCode, null);
    assert.equal(validation[0].inputTokens, null); assert.equal(validation[0].outputTokens, null); assert.equal(validation[0].totalTokens, null);
  } finally { axios.defaults.adapter = original; }
});

test('one explicitly authorized JSON repair has two charged reservations and a shared task budget', async () => {
  assert.equal(resolveModelCapabilities('unknown-offline-model').supportsJsonSchema, false);
  const original = axios.defaults.adapter;
  try {
    const f = fixture(); let calls = 0; const receipts: string[] = []; const receiptTokens: number[] = [];
    axios.defaults.adapter = async config => {
      calls++;
      assert.equal(JSON.parse(String(config.data)).response_format.type, 'json_object');
      if (calls === 2) assert.match(String(config.data), /answer: invalid_type/);
      return response(config, calls === 1 ? '{"answer":17}' : '{"answer":"wait"}');
    };
    const result = await f.service.chatFastJSON(messages, 'owner', { taskId: 'shared-task', purpose: 'review',
      structuredOutput: { name: 'decision', schema: z.object({ answer: z.string() }), repair: true },
      onResponseReceived: async receipt => { receipts.push(receipt.content); receiptTokens.push(receipt.totalTokens); },
    });
    assert.equal(result.tokens, 24); assert.equal(result.tokensKnown, true);
    assert.equal(calls, 2); assert.equal(f.reservations.length, 2); assert.equal(f.settlements.length, 2);
    assert.equal(new Set(f.reservations.map(row => row.taskId)).size, 1);
    assert.deepEqual(f.reservations.map(row => row.purpose), ['review', 'review:json-repair']);
    assert.equal(receipts.length, 2);
    assert.deepEqual(receiptTokens, [12, 24]);
    assert.deepEqual(f.spans.filter(span => span.name === 'model-schema-validation').map(span => span.errorCode), ['LLM_INVALID_JSON', null]);
  } finally { axios.defaults.adapter = original; }
});

test('second invalid repair, strict failure and unknown usage never authorize further generations', async () => {
  const original = axios.defaults.adapter;
  try {
    for (const mode of ['twice', 'strict', 'unknown']) {
      const f = fixture(mode === 'strict' ? 'gpt-4.1' : 'unknown-offline-model'); let calls = 0;
      axios.defaults.adapter = async config => {
        calls++; const result = response(config, '{"answer":17}');
        if (mode === 'unknown') delete result.data.usage;
        return result;
      };
      await assert.rejects(f.service.chatFastJSON(messages, 'owner', {
        structuredOutput: { name: 'decision', schema: z.object({ answer: z.string() }), repair: true },
      }), /LLM_INVALID_JSON/);
      assert.equal(calls, mode === 'twice' ? 2 : 1);
      assert.equal(f.settlements.length, calls);
    }
  } finally { axios.defaults.adapter = original; }
});

test('an open circuit and incompatible schema fallback never dispatch or reserve', async () => {
  const original = axios.defaults.adapter;
  try {
    const f = fixture('gpt-4.1');
    // Both configured connections at this fixture share a provider. An open provider cannot be bypassed by aliases.
    for (let i = 0; i < 5; i++) (await modelGateway.acquire(f.origin)).finish('failure');
    let sends = 0;
    axios.defaults.adapter = async config => { sends++; return response(config); };
    await assert.rejects(f.service.chatFastJSON(messages, 'owner', {
      structuredOutput: { name: 'decision', schema: z.object({ answer: z.string() }) }, fallbackConnectionIds: ['incompatible'],
    }), /CAPABILITY_MISMATCH/);
    assert.equal(sends, 0); assert.equal(f.reservations.length, 0);
  } finally { axios.defaults.adapter = original; }
});

test('budget denial on a repair preserves the first charge and sends no second generation', async () => {
  const original = axios.defaults.adapter;
  try {
    const f = fixture(); let sends = 0;
    const reserve = f.budgets.reserve;
    f.budgets.reserve = async (...args) => {
      if (f.reservations.length) throw new Error('LLM_BUDGET_EXCEEDED');
      return reserve(...args);
    };
    axios.defaults.adapter = async config => { sends++; return response(config, '{"answer":17}'); };
    await assert.rejects(f.service.chatFastJSON(messages, 'owner', {
      structuredOutput: { name: 'decision', schema: z.object({ answer: z.string() }), repair: true },
    }), /BUDGET_EXCEEDED/);
    assert.equal(sends, 1); assert.equal(f.settlements.length, 1); assert.equal(f.settlements[0].failed, false);
  } finally { axios.defaults.adapter = original; }
});

test('abort after a charged response receipt prevents repair and Retry-After abort prevents retry', async () => {
  const original = axios.defaults.adapter;
  try {
    for (const mode of ['repair', 'backoff']) {
      const f = fixture(); let sends = 0; const abort = new AbortController();
      axios.defaults.adapter = async config => {
        sends++;
        return mode === 'repair' ? response(config, '{"answer":17}')
          : { ...response(config, undefined, 429), headers: { 'retry-after': '30' } };
      };
      await assert.rejects(f.service.chatFastJSON(messages, 'owner', {
        signal: abort.signal, structuredOutput: { name: 'decision', schema: z.object({ answer: z.string() }), repair: true },
        onResponseReceived: async () => { abort.abort(); },
        onGatewayTiming: mode === 'backoff' ? () => { abort.abort(); } : undefined,
      }));
      assert.equal(sends, 1); assert.equal(f.reservations.length, 1); assert.equal(f.settlements.length, 1);
    }
  } finally { axios.defaults.adapter = original; }
});

test('an open primary uses an authorized distinct provider without a primary reservation', async () => {
  const original = axios.defaults.adapter;
  try {
    const f = fixture(); const config = f.settings.getLlmConfig;
    f.settings.getLlmConfig = async (owner, id) => ({ ...await config(owner, id),
      baseUrl: id === 'fallback' ? 'https://distinct-fallback.invalid/v1' : `${f.origin}/v1` });
    for (let i = 0; i < 5; i++) (await modelGateway.acquire(f.origin)).finish('failure');
    let sends = 0;
    axios.defaults.adapter = async item => { sends++; assert.match(item.url, /distinct-fallback/); return response(item); };
    await f.service.chatFast(messages, 'owner', { fallbackConnectionIds: ['fallback'] });
    assert.equal(sends, 1); assert.equal(f.reservations.length, 1);
  } finally { axios.defaults.adapter = original; }
});

test('SDK error HTTP status carrying completion evidence is unknown and never retried', async () => {
  let sends = 0;
  const adapter = new AiSdkModelAdapter(async () => {
    sends++;
    return Response.json({ choices: [{ message: { content: 'already generated' } }], usage: { total_tokens: 12 } }, { status: 503 });
  });
  await assert.rejects(adapter.generate({ owner: 'fixture', model: 'fixture', messages,
    connectionId: '', connectionRevision: 1, catalog: { descriptors: [], aliases: {} },
  } as never, { baseUrl: 'https://sdk-fixture.invalid/v1', apiKey: 'fixture' }),
  error => error instanceof Error && 'kind' in error && error.kind === 'transport_unknown');
  assert.equal(sends, 1);
});

test('timings measure actual admission, dispatch guard and transport boundaries', async () => {
  const original = axios.defaults.adapter;
  const f = fixture();
  const blockers = await Promise.all(Array.from({ length: 8 }, () => modelGateway.acquire(f.origin)));
  try {
    const timings: GatewayTiming[] = [];
    axios.defaults.adapter = async config => { await sleepWithAbort(8); return response(config); };
    const call = f.service.chatFast(messages, 'owner', {
      onDispatch: () => sleepWithAbort(8), onGatewayTiming: timing => timings.push(timing),
    });
    await sleepWithAbort(12);
    blockers[0].finish('success');
    await call;
    assert.equal(timings.length, 1);
    assert.ok(timings[0].queueMs >= 10);
    assert.ok(timings[0].guardMs >= 5);
    assert.ok(timings[0].totalMs >= timings[0].queueMs + timings[0].guardMs + timings[0].assembleMs + 5);
    assert.ok(Object.entries(timings[0]).every(([, value]) => value === null || Number.isInteger(value)));
    const attempt = f.spans.find(span => span.name === 'model-attempt' && span.status === 'completed');
    assert.equal(attempt.totalMs, timings[0].totalMs);
    assert.equal(attempt.cachedInputTokens, 4);
  } finally {
    blockers.forEach(lease => lease.finish('neutral'));
    axios.defaults.adapter = original;
  }
});

test('schema instructions occur once per send across prepacked/plain prompts, fallback and charged repair', async () => {
  const original = axios.defaults.adapter;
  try {
    for (const mode of ['fallback', 'repair']) for (const prepacked of [false, true]) {
      const f = fixture(mode === 'fallback' ? 'gpt-4.1' : 'unknown-offline-model');
      const schema = z.object({ answer: z.string() });
      const contract = structuredOutputInstruction({ name: 'decision', schema });
      let sends = 0;
      axios.defaults.adapter = async config => {
        sends++;
        const body = JSON.parse(String(config.data));
        assert.equal(body.response_format.type, mode === 'fallback' ? 'json_schema' : 'json_object');
        assert.equal(body.messages.filter((item: { content: string }) => item.content.includes(contract)).length, 1);
        return mode === 'fallback' && sends === 1 ? response(config, undefined, 503)
          : response(config, mode === 'repair' && sends === 1 ? '{"answer":17}' : '{"answer":"wait"}');
      };
      const input = prepacked ? [{ role: 'system' as const, content: contract }, ...messages] : messages;
      const result = await f.service.chatFastJSON(input, 'owner', {
        structuredOutput: { name: 'decision', schema, schemaInMessages: prepacked, repair: true },
        retryPolicy: 'none', ...(mode === 'fallback' ? { fallbackConnectionIds: ['fallback'] } : {}),
      });
      assert.equal(sends, 2);
      assert.equal(result.tokens, mode === 'fallback' ? 12 : 24);
      assert.deepEqual(result.data, { answer: 'wait' });
    }
  } finally { axios.defaults.adapter = original; }
});

test('actual registry capability limits optional-null restoration to strict wire responses', async () => {
  const original = axios.defaults.adapter;
  try {
    for (const model of ['gpt-4.1', 'unknown-offline-model']) {
      const f = fixture(model);
      let sends = 0;
      axios.defaults.adapter = async config => {
        sends++;
        return response(config, sends === 1 ? '{"note":null}' : '{}');
      };
      const result = await f.service.chatFastJSON(messages, 'owner', {
        structuredOutput: { name: 'optional', schema: z.object({ note: z.string().optional() }).strict(), repair: true },
      });
      assert.deepEqual(result.data, {});
      assert.equal(sends, model === 'gpt-4.1' ? 1 : 2);
      assert.equal(result.tokens, sends * 12);
    }
  } finally { axios.defaults.adapter = original; }
});

test('integrated schema calls preserve provider identity, cache breakpoints and cached/unknown fee facts', async () => {
  const original = axios.defaults.adapter;
  try {
    for (const cacheWrite of [false, true]) {
      const f = fixture('gpt-4.1');
      const reserve = f.budgets.reserve;
      const settle = f.budgets.settle;
      f.budgets.reserve = async (...args) => ({ ...await reserve(...args),
        estimateRates: resolveModelCapabilities('gpt-4.1').pricing });
      f.budgets.settle = async (...args) => ({ ...await settle(...args),
        ...settleTokenUsage({ inputTokens: 10, maxOutputTokens: 100, reservedTokens: 110 }, args[2]) });
      axios.defaults.adapter = async config => {
        const body = JSON.parse(String(config.data));
        assert.equal(body.response_format.type, 'json_schema');
        const marked = body.messages.filter((item: { content: unknown }) => Array.isArray(item.content));
        assert.equal(marked.length, 1);
        assert.equal(marked[0].role, 'system');
        assert.deepEqual(marked[0].content[0].cache_control, { type: 'ephemeral' });
        return { ...response(config), data: {
          model: 'gpt-4.1', choices: [{ message: { content: '{"answer":"wait"}' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12,
            prompt_tokens_details: { cached_tokens: 4 }, ...(cacheWrite ? { cache_creation_input_tokens: 3 } : {}) },
        } };
      };
      await f.service.chatFastJSON(messages, 'owner', { promptCaching: true,
        structuredOutput: { name: 'decision', schema: z.object({ answer: z.string() }).strict() } });
      assert.equal(f.reservations[0].providerBaseUrl, `${f.origin}/primary/v1`);
      const attempt = f.spans.find(span => span.name === 'model-attempt' && span.status === 'completed');
      assert.equal(attempt.cachedInputTokens, 4);
      assert.equal(attempt.estimatedCostUsd, cacheWrite ? null : 0.00003);
    }
  } finally { axios.defaults.adapter = original; }
});

test('503 SSE, HTML, truncated JSON and unrecognized bodies stay charged and never retry or fallback', async () => {
  const original = axios.defaults.adapter;
  try {
    for (const body of ['data: {"choices":[{"delta":{"content":"generated"}}]}\n\n',
      'data: {"usage":{"total_tokens":12}}\n\n', '{"choices":[', '<html>upstream timed out</html>',
      { partial_result: 'generated' }, { error: { message: 'partial', usage: { total_tokens: 12 } } }]) {
      const f = fixture(); let sends = 0;
      axios.defaults.adapter = async config => { sends++; return { ...response(config, undefined, 503), data: body }; };
      await assert.rejects(f.service.chatFastJSON(messages, 'owner', { fallbackConnectionIds: ['fallback'],
        structuredOutput: { name: 'decision', schema: z.object({ answer: z.string() }), repair: true } }));
      assert.equal(sends, 1); assert.equal(f.reservations.length, 1);
      assert.deepEqual(f.settlements, [{ id: 'reservation-0', usage: undefined, failed: true }]);
    }
  } finally { axios.defaults.adapter = original; }
});

test('every SDK HTTP error inspects output before allowing zero-cost rejection, including 400/401', async () => {
  for (const status of [400, 401, 403, 422, 429, 503]) {
    for (const text of [JSON.stringify({ choices: [{ message: { content: 'generated' } }], usage: { total_tokens: 12 } }),
      'data: {"usage":{"total_tokens":12}}\n\n', '{"error":']) {
      let sends = 0;
      const adapter = new AiSdkModelAdapter(async () => { sends++; return new Response(text, { status }); });
      await assert.rejects(adapter.generate({ owner: 'fixture', model: 'fixture', messages,
        connectionId: '', connectionRevision: 1, catalog: { descriptors: [], aliases: {} } } as never,
      { baseUrl: 'https://sdk-errors.invalid/v1', apiKey: 'fixture' }),
      error => error instanceof Error && 'kind' in error && error.kind === 'transport_unknown'
        && 'httpStatus' in error && error.httpStatus === status);
      assert.equal(sends, 1);
    }
  }
});

test('cancellation during settlement or an async receipt retains real usage and receipt but blocks success', async () => {
  const original = axios.defaults.adapter;
  try {
    for (const phase of ['settle', 'receipt']) for (const mode of ['signal', 'guard']) {
      const f = fixture(); const controller = new AbortController(); let active = true;
      let sends = 0; let executed = 0; const receipts: number[] = [];
      const cancel = () => { if (mode === 'signal') controller.abort(); else active = false; };
      const settle = f.budgets.settle;
      f.budgets.settle = async (...args) => { const value = await settle(...args);
        await Promise.resolve(); if (phase === 'settle') cancel(); return value; };
      axios.defaults.adapter = async config => { sends++; return response(config); };
      await assert.rejects(f.service.chatFastJSON(messages, 'owner', {
        signal: controller.signal, shouldContinue: async () => active,
        structuredOutput: { name: 'decision', schema: z.object({ answer: z.string() }), repair: true },
        onExecuted: () => { executed++; },
        onResponseReceived: async receipt => { receipts.push(receipt.totalTokens);
          await Promise.resolve(); if (phase === 'receipt') cancel(); },
      }), /cancelled/);
      assert.equal(sends, 1); assert.equal(f.settlements.length, 1);
      assert.equal(f.settlements[0].failed, false);
      assert.deepEqual(receipts, [12]); assert.equal(executed, 0);
      assert.equal(f.spans.some(span => span.status === 'completed' && span.name === 'model-schema-validation'), false);
    }
  } finally { axios.defaults.adapter = original; }
});

test('filtered, refused, missing or unknown finish reasons reject valid JSON without repair and keep known usage', async () => {
  const original = axios.defaults.adapter;
  try {
    for (const reason of ['content_filter', 'refusal', 'safety', 'tool_calls', 'unexpected_abort', null, undefined, 'stop-refusal']) {
      const f = fixture(); let sends = 0; let executed = 0; const receipts: number[] = [];
      const receiptErrors: Array<string | undefined> = [];
      axios.defaults.adapter = async config => {
        sends++; const result = response(config);
        return { ...result, data: { ...result.data, choices: [{
          finish_reason: reason === 'stop-refusal' ? 'stop' : reason,
          message: { content: '{"answer":"wait"}', ...(reason === 'stop-refusal' ? { refusal: 'denied' } : {}) },
        }] } };
      };
      await assert.rejects(f.service.chatFastJSON(messages, 'owner', { fallbackConnectionIds: ['fallback'],
        structuredOutput: { name: 'decision', schema: z.object({ answer: z.string() }), repair: true },
        onExecuted: () => { executed++; }, onResponseReceived: async receipt => {
          receipts.push(receipt.totalTokens); receiptErrors.push(receipt.responseErrorCode);
        },
      }), /LLM_OUTPUT_REJECTED|LLM_FINISH_REASON_UNKNOWN/);
      assert.equal(sends, 1); assert.equal(f.settlements.length, 1); assert.equal(f.settlements[0].failed, false);
      assert.deepEqual(receipts, [12]); assert.equal(executed, 0);
      assert.deepEqual(receiptErrors, [['content_filter', 'refusal', 'safety', 'stop-refusal'].includes(reason ?? '')
        ? 'LLM_OUTPUT_REJECTED' : 'LLM_FINISH_REASON_UNKNOWN']);
    }
  } finally { axios.defaults.adapter = original; }
});

test('one credential quota cannot trip another owner circuit while 5xx still trips the shared provider', async () => {
  const original = axios.defaults.adapter;
  try {
    const f = fixture(); const configFor = f.settings.getLlmConfig; let sends = 0;
    f.settings.getLlmConfig = async (owner, connection) => ({ ...await configFor(owner, connection), apiKey: `${owner}-key` });
    axios.defaults.adapter = async config => { sends++;
      return response(config, undefined, String(config.headers.Authorization).includes('A-key') ? 429 : 200); };
    for (let count = 0; count < 5; count++) await assert.rejects(f.service.chatFast(messages, 'A', { retryPolicy: 'none' }));
    assert.equal((await f.service.chatFast(messages, 'B', { retryPolicy: 'none' })).content, '{"answer":"wait"}');
    assert.equal(sends, 6);
    const unavailable = fixture(); let failures = 0;
    axios.defaults.adapter = async config => { failures++; return response(config, undefined, 503); };
    for (let count = 0; count < 5; count++) await assert.rejects(unavailable.service.chatFast(messages, 'A', { retryPolicy: 'none' }));
    await assert.rejects(unavailable.service.chatFast(messages, 'B', { retryPolicy: 'none' }), /CIRCUIT_OPEN/);
    assert.equal(failures, 5);
  } finally { axios.defaults.adapter = original; }
});

test('SDK credential-specific 429 is neutral to the shared provider circuit', async () => {
  let sends = 0;
  const adapter = new AiSdkModelAdapter(async (_url, init) => {
    sends++;
    if (new Headers(init?.headers).get('authorization')?.includes('A-key')) return Response.json({ error: 'quota' }, { status: 429 });
    return Response.json({ id: 'B-receipt', model: 'fixture', created: 1,
      choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'B completed' } }],
      usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } });
  }, { maxRetries: 0 });
  const request = { owner: 'fixture', model: 'fixture', messages,
    connectionId: '', connectionRevision: 1, catalog: { descriptors: [], aliases: {} } } as never;
  for (let count = 0; count < 5; count++) await assert.rejects(adapter.generate(request,
    { baseUrl: 'https://sdk-quota.invalid/v1', apiKey: 'A-key' }));
  assert.equal((await adapter.generate(request, { baseUrl: 'https://sdk-quota.invalid/v1', apiKey: 'B-key' })).text, 'B completed');
  assert.equal(sends, 6);
});


test('production work and ordinary summary dispatch task-specific strict registry schemas without duplicated field trees', async t => {
  t.mock.method(CouncilStreamService.prototype, 'append', async () => {});
  const original = axios.defaults.adapter;
  for (const key of ['business', 'summary'] as const) {
  const f = fixture('gpt-4.1');
  const row = { id: 'summary-session', owner: 'owner', revision: 1, ticker: 'AAPL', language: 'en', status: 'running',
    profileSnapshot: {}, checkpoint: { workflow: { peers: [], recallEnabled: false } }, evidenceSnapshot: [] };
  const builder = { from: () => builder, where: () => builder,
    then: (resolve: (value: unknown) => unknown) => Promise.resolve([row]).then(resolve), orderBy: async () => [] };
  Object.assign(f.service, { getInputLimit: async () => 6000 });
  let sends = 0;
  axios.defaults.adapter = async config => {
    sends++;
    const payload = JSON.parse(String(config.data));
    assert.equal(payload.response_format.type, 'json_schema');
    assert.equal(payload.response_format.json_schema.strict, true);
    const properties = payload.response_format.json_schema.schema.properties;
    assert.equal(Boolean(properties.thesisCandidates), key === 'summary');
    assert.equal(Boolean(properties.researchStance), key === 'summary');
    assert.ok(properties.response.properties.details, 'optional public analysis remains available to work and summary');
    const system = payload.messages.find((message: { role: string }) => message.role === 'system').content;
    assert.equal(system.split('thesisCandidates').length - 1, key === 'summary' ? 1 : 0);
    assert.equal(system.split('researchStance').length - 1, key === 'summary' ? 1 : 0);
    assert.doesNotMatch(system, /thesisCandidates:\{/);
    const result = response(config, JSON.stringify({ conclusion: 'Uncertain', evidenceIds: [], asOf: '2026-12-03', currency: null,
      units: 'unknown', assumptions: [], gaps: ['No verified evidence'], skillVersions: [],
      response: { thesis: 'Uncertain', evidencePoints: [], risks: [], nextChecks: [] } }));
    assert.equal(payload.stream, true, 'The production public observer uses the incremental transport');
    return { ...result, data: Readable.from([Buffer.from(`data: ${JSON.stringify({ model: 'fixture',
      choices: [{ index: 0, delta: { content: result.data.choices[0].message.content }, finish_reason: 'stop' }],
      usage: result.data.usage })}\n\ndata: [DONE]\n\n`)]) };
  };
  try {
    const executor = new CouncilWorkflowExecutor({ db: { select: () => builder }, llm: f.service,
      store: { markRemote: async () => {} }, activity: async () => {} } as never);
    await executor.execute(row as never, { id: key, key, position: 0, dependencies: [], skills: [] } as never,
      { id: 'attempt', revision: 1, kind: 'work' } as never,
      { id: 'researcher', name: 'Offline', model: 'fast', instructions: '' } as never, []);
    assert.equal(sends, 1);
  } finally { axios.defaults.adapter = original; }
  }
});


test('damaged JSON and root-only diagnostics keep one paid receipt without field repair', async () => {
  const original = axios.defaults.adapter;
  try {
    const schema = z.object({ answer: z.string() }).strict();
    const cases = [
      { content: '{"answer":', schema },
      { content: 'private damaged provider document', schema },
      { content: 'null', schema },
      { content: '{"answer":"wait","private-extra":true}', schema },
      { content: '{"answer":"wait"}', schema: schema.refine(() => false, 'private refinement message') },
    ];
    for (const scenario of cases) {
      const f = fixture(); let calls = 0;
      const receipts: Array<{ content: string; totalTokens: number; usageKnown?: boolean }> = [];
      axios.defaults.adapter = async config => { calls++; return response(config, scenario.content); };
      await assert.rejects(f.service.chatFastJSON(messages, 'owner', {
        taskId: 'damaged-receipt', structuredOutput: { name: 'decision', schema: scenario.schema, repair: true },
        onResponseReceived: async receipt => { receipts.push(receipt); },
      }), error => {
        assert.match(String(error), /LLM_INVALID_JSON/);
        assert.doesNotMatch(String(error), /private|answer|refinement/);
        return true;
      });
      assert.equal(calls, 1, 'Only identifiable field failures can authorize a charged schema repair');
      assert.equal(f.reservations.length, 1);
      assert.equal(f.settlements.length, 1);
      assert.equal(f.settlements[0].failed, false, 'A completed invalid document retains its measured charge');
      assert.deepEqual(receipts.map(receipt => [receipt.content, receipt.totalTokens, receipt.usageKnown]),
        [[scenario.content, 12, true]], 'The exact original response remains available for local reparse');
    }
  } finally { axios.defaults.adapter = original; }
});

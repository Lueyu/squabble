import 'reflect-metadata';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import { type AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { settleTokenUsage } from '../llm-budget/llm-budget.rules';
import { LlmService, type LlmCallOptions } from './llm.service';
import type { StreamTiming } from './model-stream';

const usage = { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25,
  prompt_tokens_details: { cached_tokens: 6 }, cache_creation_input_tokens: 4, completion_tokens_details: { reasoning_tokens: 2 } };
const payload = (content: unknown, finish = 'stop') => ({ model: 'fixture-reported',
  choices: [{ message: { role: 'assistant', content }, finish_reason: finish }], usage });
const jsonType = { 'Content-Type': 'Application/JSON; charset=utf-8' };
const structuredOutput = { name: 'answer', schema: z.strictObject({ content: z.string() }), repair: true };

async function gateway(t: TestContext, reply: (res: ServerResponse) => void) {
  const posts: Array<{ method: string; path: string; stream: boolean }> = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const part of req) chunks.push(part);
    posts.push({ method: req.method!, path: req.url!, stream: JSON.parse(Buffer.concat(chunks).toString()).stream });
    reply(res);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  });
  const baseUrl = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v1';
  const settlements: Array<{ raw: unknown; failed: boolean }> = [];
  const receipts: Array<Parameters<NonNullable<LlmCallOptions['onResponseReceived']>>[0]> = [];
  const timings: StreamTiming[] = [], visible: string[] = [];
  let reservations = 0;
  const service = new LlmService({ getLlmConfig: async () => ({ source: 'environment', baseUrl, apiKey: 'fixture',
    fastModel: 'gpt-4.1', slowModel: 'gpt-4.1' }) } as never, {
    reserve: async () => ({ id: 'fixture-' + ++reservations, maxOutputTokens: 100 }),
    settle: async (_owner: string, _id: string, raw: unknown, failed = false) => {
      settlements.push({ raw, failed });
      return settleTokenUsage({ inputTokens: 100, maxOutputTokens: 100, reservedTokens: 200 }, raw);
    },
  } as never);
  const options: LlmCallOptions = { route: { mode: 'api' }, fallbackConnectionIds: ['fixture-fallback'],
    onResponseReceived: async receipt => { receipts.push(receipt); },
    streamObserver: { outputTokenBasis: 'visible_text', onText: async text => { visible.push(text); return text; },
      onTiming: sample => { timings.push(sample); } } };
  return { service, options, receipts, visible, timings, settlements, assertOneDispatch() {
    assert.deepEqual(posts, [{ method: 'POST', path: '/v1/chat/completions', stream: true }]);
    assert.equal(reservations, 1);
    assert.equal(settlements.length, 1);
  } };
}

const messages = [{ role: 'user' as const, content: 'fixture' }];

for (const contentType of [jsonType['Content-Type'], 'Application/Chat+JSON; charset=utf-8']) {
  test('HTTP stream request consumes one split UTF-8 receipt with buffered timing for ' + contentType, async t => {
    const content = '{"content":"公开"}';
    const f = await gateway(t, res => {
      const bytes = Buffer.from(JSON.stringify(payload(content)));
      const split = bytes.indexOf(Buffer.from('公')) + 1;
      res.writeHead(200, { 'Content-Type': contentType });
      res.write(bytes.subarray(0, split));
      setImmediate(() => res.end(bytes.subarray(split)));
    });
    const result = await f.service.chatFastJSON(messages, 'owner', { ...f.options, structuredOutput });
    f.assertOneDispatch();
    assert.deepEqual(result, { data: { content: '公开' }, tokens: 25, tokensKnown: true });
    assert.deepEqual(f.settlements, [{ raw: usage, failed: false }]);
    assert.deepEqual(f.receipts, [{ content, totalTokens: 25, usageKnown: true, schemaName: 'answer', strictJsonSchema: true }]);
    assert.deepEqual(f.visible, []);
    assert.equal(f.timings.length, 1);
    const [timing] = f.timings;
    assert.deepEqual([timing.firstVisibleTextAtMs, timing.lastVisibleTextAtMs, timing.ttftMs, timing.tpotMs], [null, null, null, null]);
    assert.equal(timing.retryCount, 0);
    assert.ok(timing.totalMs >= 0 && timing.queueMs! >= 0);
  });
}

test('HTTP buffered stream receipts keep refusal, truncated output and strict field validation', async t => {
  for (const [finish, content, expected] of [
    ['content_filter', '{"content":"private"}', 'LLM_OUTPUT_REJECTED'],
    ['length', '{"content":"short"}', 'LLM_OUTPUT_LIMIT'],
    ['stop', '{"content":42}', 'LLM_INVALID_JSON'],
  ]) {
    const f = await gateway(t, res => { res.writeHead(200, jsonType); res.end(JSON.stringify(payload(content, finish))); });
    await assert.rejects(f.service.chatFastJSON(messages, 'owner', { ...f.options, structuredOutput }), new RegExp(expected));
    f.assertOneDispatch();
    assert.deepEqual(f.settlements, [{ raw: usage, failed: false }]);
    assert.equal(f.receipts.length, 1);
    assert.equal(f.receipts[0].responseErrorCode, finish === 'stop' ? undefined : expected);
    assert.deepEqual(f.visible, []);
  }
});

test('HTTP malformed, oversized and cancelled JSON bodies settle unknown without another dispatch', async t => {
  for (const mode of ['malformed', 'oversized', 'cancelled']) {
    const abort = new AbortController();
    let oversizedBodyEnded = false;
    const f = await gateway(t, res => {
      res.writeHead(200, jsonType);
      if (mode === 'cancelled') res.write('{"choices":[', () => abort.abort());
      else if (mode === 'oversized') {
        // Leave a syntactically valid response open. Its byte limit must take effect before EOF.
        res.write(JSON.stringify(payload('界'.repeat(180_000))));
        const deadline = setTimeout(() => { oversizedBodyEnded = true; res.end(); }, 5000);
        res.once('close', () => clearTimeout(deadline));
      } else res.end('{"choices":[');
    });
    await assert.rejects(f.service.chatFast(messages, 'owner', { ...f.options, signal: abort.signal }));
    f.assertOneDispatch();
    assert.equal(oversizedBodyEnded, false);
    assert.deepEqual(f.settlements, [{ raw: undefined, failed: true }]);
    assert.deepEqual(f.receipts, []);
    assert.deepEqual(f.visible, []);
  }
});

test('HTTP SSE publishes first text before the final bytes and measures visible TPOT', async t => {
  const frame = (data: unknown) => 'data: ' + JSON.stringify(data) + '\r\n\r\n';
  const first = frame({ choices: [{ index: 0, delta: { content: '开' } }] });
  let finish: () => void;
  const f = await gateway(t, res => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    const timeout = setTimeout(() => res.destroy(), 5000);
    res.once('close', () => clearTimeout(timeout));
    res.write(first);
    finish = () => res.end(frame({ model: 'sse-model', choices: [{ index: 0, delta: { content: '始' }, finish_reason: 'stop' }] })
      + frame({ choices: [], usage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 } }) + 'data: [DONE]\r\n\r\n');
  });
  f.options.streamObserver!.onText = async text => {
    f.visible.push(text);
    if (text === '开') void delay(20).then(() => finish());
    return text;
  };
  const result = await f.service.chatFast(messages, 'owner', f.options);
  f.assertOneDispatch();
  assert.deepEqual(f.visible, ['开', '始']);
  assert.equal(result.content, '开始');
  assert.equal(result.model, 'sse-model');
  assert.equal(result.totalTokens, 9);
  assert.equal(f.receipts.length, 1);
  const [timing] = f.timings;
  assert.ok(timing.ttftMs !== null && timing.ttftMs >= 0);
  assert.ok(timing.tpotMs !== null && timing.tpotMs > 0);
  assert.equal(timing.tpotMs, timing.lastVisibleTextAtMs! - timing.firstVisibleTextAtMs!);
  assert.equal(timing.retryCount, 0);
});

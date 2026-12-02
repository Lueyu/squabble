import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { consumeCompletionStream, VisibleTextTiming } from './model-stream';
import { PublicJsonStream } from './public-json-stream';
import { AiSdkModelAdapter } from './ai-sdk-model.adapter';
import type { ModelStepRequest } from './model-step.interface';

async function* bytes(text: string, width = 1) {
  const encoded = new TextEncoder().encode(text);
  for (let i = 0; i < encoded.length; i += width) yield encoded.slice(i, i + width);
}
const chunk = (delta: object, finish_reason: string | null = null) => ({
  id: 'fixture', model: 'fixture-model', created: 1,
  choices: [{ index: 0, delta, finish_reason }],
});
const frame = (value: unknown) => `data: ${JSON.stringify(value)}\r\n\r\n`;

test('SSE parser preserves split CRLF, split UTF8, cached and reasoning usage, ignores comments', async () => {
  const seen: unknown[] = [];
  await consumeCompletionStream(bytes(': keepalive\r\n\r\n' + frame(chunk({ content: '中文' })) + frame({ choices: [], usage: {
    prompt_tokens: 9, completion_tokens: 4, total_tokens: 13,
    prompt_tokens_details: { cached_tokens: 7 }, completion_tokens_details: { reasoning_tokens: 2 },
  } }) + 'data: [DONE]\r\n\r\n'), async value => { seen.push(value); });
  assert.equal((seen[0] as {choices: {delta: {content: string}}[]}).choices[0].delta.content, '中文');
  assert.deepEqual((seen[1] as {usage: unknown}).usage, { prompt_tokens: 9, completion_tokens: 4, total_tokens: 13,
    prompt_tokens_details: { cached_tokens: 7 }, completion_tokens_details: { reasoning_tokens: 2 } });
});
test('EOF and abort never pretend the provider completed', async () => {
  await assert.rejects(consumeCompletionStream(bytes(frame(chunk({ content: 'partial' }))), async () => {}), /MODEL_STREAM_INCOMPLETE/u);
  const abort = new AbortController(); abort.abort();
  await assert.rejects(consumeCompletionStream(bytes('data: [DONE]\n\n'), async () => {}, abort.signal));
});
test('public JSON projection streams only allowlisted paths across escaped and unicode boundaries', () => {
  const input = JSON.stringify({ reasoning: 'PRIVATE', tool_calls: [{ arguments: { content: 'SECRET' } }],
    response: { thesis: '公开 "引号" 😀\n继续', private: 'HIDDEN' }, evidenceIds: ['secret-id'] });
  const projector = new PublicJsonStream();
  let text = '';
  for (const char of input) text += projector.push(char);
  assert.equal(text, '公开 "引号" 😀\n继续');
  assert.equal(new PublicJsonStream().push('{"reviews":[{"feedback":"private"}]}'), '');
});
test('visible token timing is null unless the denominator and visible boundaries are known', () => {
  const timing = new VisibleTextTiming();
  assert.equal(timing.finish(4, true).ttftMs, null);
  timing.visible('first'); timing.visible('last');
  assert.equal(timing.finish(1, true).tpotMs, null);
  assert.equal(timing.finish(4, false).tpotMs, null);
  assert.ok(timing.finish(4, true).tpotMs >= 0);
});
const request: ModelStepRequest = { owner: 'fixture-owner', connectionId: '', connectionRevision: 1,
  model: 'fixture-model', messages: [{ role: 'user', content: 'fixture' }],
  catalog: { catalogVersionId: 'fixture', schemaHash: 'a'.repeat(64), descriptors: [], aliases: {}, connectionRevisions: {} } };
const connection = { baseUrl: 'https://fixture.invalid/v1', apiKey: 'fake-test-only' };
test('SDK emits first text before completion; one dispatch and final usage receipt', async () => {
  let sends = 0, finish: (() => void) | undefined;
  const adapter = new AiSdkModelAdapter(async (_url, init) => {
    sends++; assert.equal(JSON.parse(String(init?.body)).stream, true);
    return new Response(new ReadableStream({ start(controller) {
      controller.enqueue(new TextEncoder().encode(frame(chunk({ content: 'first' }))));
      finish = () => { controller.enqueue(new TextEncoder().encode(frame(chunk({ content: 'last' }, 'stop'))
        + frame({ choices: [], usage: { prompt_tokens: 8, completion_tokens: 3, total_tokens: 11 } }) + 'data: [DONE]\n\n')); controller.close(); };
    } }), { headers: { 'content-type': 'text/event-stream' } });
  });
  const seen: string[] = [];
  const result = await adapter.stream(request, connection, undefined, { onText: async text => {
    seen.push(text); if (text === 'first') finish!(); return text;
  } });
  assert.deepEqual(seen, ['first', 'last']); assert.equal(sends, 1);
  assert.equal(result.text, 'firstlast'); assert.equal(result.usage?.totalTokens, 11);
});
test('SDK midstream disconnect and abort never retry', async () => {
  let sends = 0;
  const adapter = new AiSdkModelAdapter(async () => {
    sends++;
    return new Response(new ReadableStream({ start(controller) {
      controller.enqueue(new TextEncoder().encode(frame(chunk({ content: 'partial' }))));
      setTimeout(() => controller.error(new Error('fixture disconnect')), 1);
    } }), { headers: { 'content-type': 'text/event-stream' } });
  });
  await assert.rejects(adapter.stream(request, connection, undefined, { onText: async text => text }), /MODEL_TRANSPORT_UNKNOWN/u);
  assert.equal(sends, 1);
});


test('SDK EOF before final receipt remains unknown instead of accepting partial text', async () => {
  let sends = 0;
  const adapter = new AiSdkModelAdapter(async () => {
    sends++;
    return new Response(frame(chunk({ content: 'unfinished' })), { headers: { 'content-type': 'text/event-stream' } });
  });
  await assert.rejects(adapter.stream(request, connection, undefined, { onText: async text => text }), /MODEL_TRANSPORT_UNKNOWN/u);
  assert.equal(sends, 1);
});

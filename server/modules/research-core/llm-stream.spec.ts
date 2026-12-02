import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import axios from 'axios';
import { Readable } from 'node:stream';
import { LlmService } from './llm.service';
import { PublicJsonStream } from './public-json-stream';

const frame = (data: unknown) => `data: ${JSON.stringify(data)}\r\n\r\n`;
function service(settlements: unknown[], spans: unknown[]) {
  return new LlmService({ getLlmConfig: async () => ({ source: 'environment', baseUrl: 'https://fixture.invalid/v1',
    apiKey: 'test-only', fastModel: 'fixture', slowModel: 'fixture' }) } as never,
  { reserve: async () => ({ id: 'fixture-reservation', maxOutputTokens: 200 }),
    settle: async (_owner: string, _id: string, usage: unknown, failed: boolean) => {
      settlements.push({ usage, failed }); return { known: Boolean(usage), inputTokens: 9, outputTokens: 4, chargedTokens: 13 };
    } } as never, undefined, { recordSpan: (_owner: string, value: unknown) => { spans.push(value); } } as never);
}
test('LlmService streams real public first text, keeps usage details, persists receipt before parse, emits correlated measured span', async () => {
  const original = axios.post, settlements: unknown[] = [], spans: unknown[] = [], receipts: unknown[] = [];
  const publicText: string[] = [], projector = new PublicJsonStream(); let sends = 0;
  let acknowledgeFirst: () => void;
  const firstVisible = new Promise<void>(resolve => { acknowledgeFirst = resolve; });
  const llm = service(settlements, spans);
  try {
    axios.post = (async (_url: string, body: {stream: boolean}, config: {signal: AbortSignal}) => {
      sends++; assert.equal(body.stream, true); assert.ok(config.signal);
      const source = async function* () {
        yield Buffer.from(frame({ choices: [{ delta: { reasoning_content: 'PRIVATE' } }] }));
        yield Buffer.from(frame({ model: 'actual-fixture', choices: [{ delta: { content: '{"content":"首字' } }] }));
        await firstVisible;
        assert.deepEqual(publicText, ['首字'], 'public preview happens before the final provider chunk');
        yield Buffer.from(frame({ choices: [{ delta: { content: '末字"}' }, finish_reason: 'stop' }] }));
        yield Buffer.from(frame({ choices: [], usage: { prompt_tokens: 9, completion_tokens: 4, total_tokens: 13,
          prompt_tokens_details: { cached_tokens: 7 }, completion_tokens_details: { reasoning_tokens: 1 } } }));
        yield Buffer.from('data: [DONE]\r\n\r\n');
      };
      return { status: 200, data: Readable.from(source()) };
    }) as never;
    const result = await llm.chatFastJSON([{ role: 'user', content: 'fixture' }], 'fixture-owner', {
      route: { mode: 'api' }, streamObserver: { onText: async text => { const safe = projector.push(text); if (safe) { publicText.push(safe); acknowledgeFirst(); } return safe; } },
      telemetryContext: { sessionId: 'fixture-session', cycleId: 'fixture-cycle', revision: 3 },
      onResponseReceived: async response => { receipts.push(response); },
    });
    assert.deepEqual(result.data, { content: '首字末字' }); assert.equal(sends, 1); assert.equal(receipts.length, 1);
    assert.equal((settlements[0] as {usage: {prompt_tokens_details: {cached_tokens: number}}}).usage.prompt_tokens_details.cached_tokens, 7);
    const span = spans.findLast(value => (value as {name: string}).name === 'model-attempt') as { ttftMs: number; tpotMs: null; totalMs: number; retryCount: number; sessionId: string };
    assert.equal(span.sessionId, 'fixture-session'); assert.equal(span.retryCount, 0); assert.ok(span.ttftMs >= 0);
    assert.ok(span.totalMs >= span.ttftMs); assert.equal(span.tpotMs, null);
  } finally { axios.post = original; }
});
test('LlmService half stream and abort settle failed_unknown with one send even when transient retry requested', async () => {
  const original = axios.post; let sends = 0;
  try {
    for (const abortMode of [false, true]) {
      const settlements: unknown[] = []; const abort = new AbortController();
      axios.post = (async () => {
        sends++;
        return { status: 200, data: Readable.from((async function* () {
          yield Buffer.from(frame({ choices: [{ delta: { content: '{"content":"partial' } }] }));
          if (abortMode) abort.abort();
          throw new Error('fixture reset');
        })()) };
      }) as never;
      await assert.rejects(service(settlements, []).chatFastJSON([{ role: 'user', content: 'fixture' }], 'owner', {
        route: { mode: 'api' }, retryPolicy: 'transient', signal: abort.signal,
        streamObserver: { onText: async () => '' },
      }));
      assert.deepEqual(settlements, [{ usage: undefined, failed: true }]);
    }
    assert.equal(sends, 2);
  } finally { axios.post = original; }
});

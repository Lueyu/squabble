import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ModelStepService } from './model-step.service';
import { AiSdkModelAdapter } from './ai-sdk-model.adapter';
import type { ModelStepRequest, StepObservation } from './model-step.interface';
import { registeredPrompt } from './prompt-registry';
import { PublicJsonStream } from './public-json-stream';
import type { TelemetrySpanRecord } from '../../../shared/telemetry.interface';

const settings = { getLlmConfig: async () => ({ source: 'user' as const, baseUrl: 'https://fixture.invalid/v1',
  apiKey: 'fake', fastModel: 'configured-alias', slowModel: 'configured-alias' }) };
const context: StepObservation = { stepId: 'saved-step', identity: { sessionId: 'owned-session', revision: 3,
  cycleId: 'saved-cycle', memberId: 'member', taskId: 'saved-task', attemptId: 'saved-attempt' }, guardMs: 2, assembleMs: 3 };
async function request(service: ModelStepService): Promise<ModelStepRequest> {
  const resolved = await service.resolve('fixture-owner', 'fixture-connection', 'fast');
  return { ...resolved, owner: 'fixture-owner', connectionRevision: 1,
    messages: [{ role: 'user', content: 'fixture' }], catalog: { catalogVersionId: 'fixture', schemaHash: 'a'.repeat(64),
      descriptors: [], aliases: {}, connectionRevisions: {} } };
}
test('ModelStep nonstream observation uses durable identity, real model and null TTFT; unscoped calls emit no synthetic trace', async () => {
  const spans: TelemetrySpanRecord[] = [];
  const adapter = new AiSdkModelAdapter(async () => Response.json({ id: 'receipt', model: 'actually-executed', created: 1,
    choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'final' } }],
    usage: { prompt_tokens: 8, completion_tokens: 3, total_tokens: 11 } }));
  const service = new ModelStepService(settings, adapter, { recordSpan: (_owner: string, span: TelemetrySpanRecord) => { spans.push(span); } } as never);
  const input = await request(service);
  input.promptVersion = registeredPrompt('council.discussion').promptVersion;
  await service.generate(input); assert.equal(spans.length, 0);
  await service.generate(input, undefined, context);
  assert.equal(spans.length, 1); assert.equal(spans[0].id, 'runtime-step:saved-step');
  assert.equal(spans[0].runId, 'research:owned-session:3:saved-cycle'); assert.equal(spans[0].sessionId, 'owned-session');
  assert.equal(spans[0].model, 'actually-executed'); assert.equal(spans[0].configuredModel, 'configured-alias');
  assert.equal(spans[0].promptVersion, input.promptVersion);
  assert.equal(spans[0].ttftMs, null); assert.equal(spans[0].tpotMs, null); assert.ok(spans[0].totalMs >= 0);
});
test('ModelStep observed streaming reports safe visible timing in the same durable span and retains cache detail', async () => {
  const spans: TelemetrySpanRecord[] = [], projector = new PublicJsonStream();
  const frame = (data: unknown) => `data: ${JSON.stringify(data)}\n\n`;
  const adapter = new AiSdkModelAdapter(async () => new Response(
    frame({ id: 'receipt', model: 'actually-executed', created: 1, choices: [{ index: 0, delta: { content: '{"content":"first' }, finish_reason: null }] })
    + frame({ id: 'receipt', model: 'actually-executed', created: 1, choices: [{ index: 0, delta: { content: 'last"}' }, finish_reason: 'stop' }] })
    + frame({ choices: [], usage: { prompt_tokens: 8, completion_tokens: 3, total_tokens: 11, prompt_tokens_details: { cached_tokens: 5 } } })
    + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } }));
  const service = new ModelStepService(settings, adapter, { recordSpan: (_owner: string, span: TelemetrySpanRecord) => { spans.push(span); } } as never);
  await service.stream(await request(service), undefined, { context, onText: async text => projector.push(text) });
  assert.equal(spans.length, 1); assert.equal(spans[0].id, 'runtime-step:saved-step');
  assert.ok(spans[0].ttftMs >= 0); assert.equal(spans[0].tpotMs, null);
  assert.equal(spans[0].promptVersion, null, 'Historical unstamped requests do not acquire a stamp');
  assert.equal(spans[0].cachedInputTokens, 5); assert.equal(spans[0].retryCount, 0);
});

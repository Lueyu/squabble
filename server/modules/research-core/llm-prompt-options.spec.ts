import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LlmService } from './llm.service';
import { registeredPrompt } from './prompt-registry';

test('JSON entrypoints accept omitted options and preserve an explicit prompt version', async () => {
  const service = new LlmService(undefined, undefined);
  const captured: Array<{ promptVersion?: string }> = [];
  Reflect.set(service, 'chat', async (_messages: unknown, _tier: unknown, _owner: unknown, options: { promptVersion?: string }) => {
    captured.push(options);
    return { content: '{}', promptTokens: 1, completionTokens: 1, totalTokens: 2, usageKnown: true };
  });
  assert.deepEqual((await service.chatFastJSON([{ role: 'user', content: 'Return JSON.' }], 'fixture')).data, {});
  assert.deepEqual((await service.chatSlowJSON([{ role: 'user', content: 'Return JSON.' }], 'fixture')).data, {});
  const explicit = registeredPrompt('council.workflow-review').promptVersion;
  await service.chatFastJSON([{ role: 'user', content: 'Return JSON.' }], 'fixture', { promptVersion: explicit });
  assert.equal(captured[0].promptVersion, registeredPrompt('llm.json-protocol').promptVersion);
  assert.equal(captured[1].promptVersion, registeredPrompt('llm.json-protocol').promptVersion);
  assert.equal(captured[2].promptVersion, explicit);
});

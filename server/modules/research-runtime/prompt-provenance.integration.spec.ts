import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { RuntimeJournalService } from './runtime-journal.service';
import { RuntimeInvocationsService } from './runtime-invocations.service';
import { ResearchRuntimeService } from './research-runtime.service';
import { canonicalHash } from './runtime-contract';
import { registeredPrompt } from '../research-core/prompt-registry';
import { decryptSecret } from '../settings/settings-security';
import type { ModelStepRequest } from '../research-core/model-step.interface';

test('real journal persists the exact sent template stamps, including final convergence and its base', async () => {
  const url = 'postgres://postgres:test-only@127.0.0.1:55450/squabble_w2_b4_test';
  const namespace = `w2_prompt_${randomUUID().replaceAll('-', '')}`;
  const admin = postgres(url, { max: 1, onnotice: () => {} });
  const client = postgres(url, { max: 1, onnotice: () => {}, connection: { search_path: namespace } });
  await admin.unsafe(`CREATE SCHEMA ${namespace}`);
  try {
    await client.unsafe(readFileSync('scripts/db/01_schema.sql', 'utf8'));
    const db = drizzle(client), key = 'offline-provenance-test-key';
    const journal = new RuntimeJournalService(db, key);
    const owner = randomUUID(), sessionId = randomUUID();
    const payload = { holdings: [], cash: [], sourcePayloads: [], context: {} };
    const run = await journal.create({ identity: { owner, sessionId, cycleId: randomUUID(), memberId: 'fixture', revision: 1, turn: 0, executionAttempt: 1 },
      driver: 'controlled', frozenInput: { version: 1, payload, payloadHash: canonicalHash(payload), datasets: [], datasetVersionIds: [] },
      policy: { loopOwner: 'runtime', maxModelRequestsPerStep: 1, sdkRetries: 0, sdkToolExecution: false,
        sdkToolApproval: false, providerExecutedWrites: false, fallback: null, maxSteps: 2, maxTools: 1 } });
    const requests: ModelStepRequest[] = [];
    const runtime = new ResearchRuntimeService(journal, { generate: async request => {
      requests.push(structuredClone(request));
      return { text: 'fixture', toolCalls: [], finishReason: 'stop', usage: null, providerRequestId: null };
    } }, new RuntimeInvocationsService(db, key), {
      shouldContinue: async () => true, assertScope: async () => {},
      dispatch: { reserve: async () => ({ budgetId: randomUUID() }), settle: async () => {} },
      tools: { invoke: async () => assert.fail('No tools requested') },
      approvals: { park: async () => assert.fail('No write authorization') },
    });
    let validations = 0;
    const primary = registeredPrompt('council.workflow-work');
    const result = await runtime.execute({ owner, runId: run.id,
      scope: { owner, runId: run.id, sessionId, revision: 1, leaseToken: '', allowedInstrumentIds: [],
        allowedAccountIds: [], allowedDataClasses: ['public'], sourceVersions: [], permissionRevision: 1 },
      modelRequest: { owner, connectionId: '', connectionRevision: 1, model: 'fixture', promptVersion: primary.promptVersion, prefixPackingVersion: 'static-first@1',
        messages: [{ role: 'system', content: primary.template }],
        catalog: { catalogVersionId: 'fixture', schemaHash: 'a'.repeat(64), descriptors: [], connectionRevisions: {}, aliases: {} } },
      validateFinal: async () => { if (++validations === 1) throw new Error('FIXTURE_REPAIR'); },
    });
    assert.equal(result.status, 'accepted');
    const saved = await journal.read(owner, run.id);
    assert.equal(saved.steps.length, 2);
    for (const [index, step] of saved.steps.entries()) {
      const request: unknown = JSON.parse(decryptSecret(step.requestEnc, key));
      assert.deepEqual(request, requests[index]);
      assert.equal(step.requestHash, canonicalHash(request));
    }
    assert.equal(requests[0].messages[0].content, primary.template, 'Versioned requests retain the stable system prefix');
    assert.equal(requests[0].promptVersion, primary.promptVersion);
    assert.equal(requests[1].promptVersion, registeredPrompt('runtime.final-convergence').promptVersion);
    assert.deepEqual(requests[1].promptVersions, [primary.promptVersion]);
  } finally {
    await client.end(); await admin.unsafe(`DROP SCHEMA ${namespace} CASCADE`); await admin.end();
  }
});

test('old stamped and unstamped packing retains the original frozen-first request hash', () => {
  const runtime = new ResearchRuntimeService(undefined, undefined, undefined);
  const payload = { holdings: [], cash: [], sourcePayloads: [], context: {} };
  const frozen = { version: 1, payload, payloadHash: canonicalHash(payload), datasets: [], datasetVersionIds: [] };
  const primary = registeredPrompt('council.discussion');
  for (const stamp of [undefined, primary.promptVersion]) {
    const request: ModelStepRequest = { owner: 'fixture', connectionId: '', connectionRevision: 1, model: 'fixture',
      ...(stamp ? { promptVersion: stamp } : {}), messages: [{ role: 'system', content: 'Stable system' }, { role: 'user', content: 'User' }],
      catalog: { catalogVersionId: 'fixture', schemaHash: 'a'.repeat(64), descriptors: [], connectionRevisions: {}, aliases: {} } };
    const packed = runtime.initialRequest(request, frozen);
    if (!stamp) assert.equal(Object.hasOwn(packed, 'promptVersion'), false, 'Never invent a historical stamp');
    const historical = { ...request, messages: [{ role: 'system', content: `Frozen owner input (complete holdings and cash):\n${JSON.stringify(payload)}` }, ...request.messages] };
    assert.equal(canonicalHash(packed), canonicalHash(historical));
    const intermediate = { ...request, promptVersion: primary.promptVersion, promptPrefixVersion: 1 as const };
    const packedIntermediate = runtime.initialRequest(intermediate, frozen);
    assert.equal(packedIntermediate.messages[0].content, 'Stable system');
    assert.equal(packedIntermediate.promptVersion, primary.promptVersion);
    assert.equal(packedIntermediate.promptPrefixVersion, 1);
    assert.equal(packedIntermediate.prefixPackingVersion, undefined, 'Do not rewrite a saved intermediate contract');
  }
});

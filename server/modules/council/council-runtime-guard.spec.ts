import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CouncilRuntimeGuard, type GuardSnapshot } from './council-runtime-guard';

test('verified snapshots use one read, new tools and settlement retain full authority checks', async () => {
  const snapshot: GuardSnapshot = { version: 1, vector: 'selected-source:1' };
  let reads = 0, deep = 0;
  const guard = new CouncilRuntimeGuard(async () => { reads++; return snapshot; }, async () => { deep++; }, Date.now() + 60000, snapshot);
  await Promise.all([guard.verify(), guard.verify()]);
  assert.equal(deep, 1);
  assert.equal(reads, 3);
  reads = 0;
  await guard.verify();
  assert.equal(reads, 1);
  await guard.verify('tool-a');
  assert.equal(deep, 2);
  await guard.verify('tool-a');
  assert.equal(deep, 2);
  await guard.verify(undefined, true);
  assert.equal(deep, 3);
});

test('persisted authority rejects revocation followed by re-enable, including a resumed process', async () => {
  const before: GuardSnapshot = { version: 1, vector: 'selected-source:1' };
  const restored = { ...before, vector: 'selected-source:3' };
  const guard = new CouncilRuntimeGuard(async () => restored, async () => {}, Date.now() + 60000, before);
  await assert.rejects(guard.verify(), /RUNTIME_SOURCE_OR_SCOPE_CHANGED/);
});

test('expiry, initialization changes and unstamped authority cannot authorize dispatch', async () => {
  const before: GuardSnapshot = { version: 1, vector: 'selected-source:1' };
  let snapshot = before;
  const guard = new CouncilRuntimeGuard(async () => snapshot, async () => { snapshot = { ...before, vector: 'selected-source:2' }; }, Date.now() + 60000, before);
  await assert.rejects(guard.verify(), /RUNTIME_SOURCE_OR_SCOPE_CHANGED/);
  const expired = new CouncilRuntimeGuard(async () => before, async () => assert.fail(), Date.now() - 1, before);
  await assert.rejects(expired.verify(), /RUNTIME_SOURCE_OR_SCOPE_CHANGED/);
  let checks = 0;
  const legacy = new CouncilRuntimeGuard(async () => assert.fail(), async () => { checks++; }, Date.now() + 60000);
  await assert.rejects(legacy.verify(), /RUNTIME_LEGACY_AUTHORITY_REAUTH_REQUIRED/);
  assert.equal(checks, 0);
});

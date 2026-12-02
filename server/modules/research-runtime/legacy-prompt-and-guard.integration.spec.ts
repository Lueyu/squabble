import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runLegacyReplayCheck } from '../../../scripts/fixtures/w2-track4/full-guard-benchmark';

test('actual f68e779 saved steps replay in both b4 paths offline without stamp/hash changes but require new authorization for dispatch/publication', async () => {
  const result = await runLegacyReplayCheck();
  assert.equal(result.proofs.length, 2);
  for (const proof of result.proofs) {
    assert.equal(proof.historicalSteps, 6);
    assert.equal(proof.historicalPromptStampsAbsent, true);
    assert.equal(proof.requestHashesUnchanged, true);
    assert.equal(proof.encryptedRequestsUnchanged, true);
    assert.equal(proof.initialRequestUnchanged, true);
    assert.equal(proof.modelDispatchesDuringReplay, 0);
    assert.equal(proof.offlineReservationSettled, true);
    assert.equal(proof.offlineReplayAccepted, true);
    assert.equal(proof.reenabledLegacySourceDenied, true);
    assert.equal(proof.publicationCallbacksDuringReplay, 0);
    assert.equal(proof.snapshotSqlDuringLegacyReplay, 0);
    assert.equal(proof.revokedLegacySourceDenied, true);
  }
});

for (const usage of [
  { inputTokens: 100, outputTokens: 20, totalTokens: 120, cachedInputTokens: 60, reasoningTokens: 4 },
  { inputTokens: 100, outputTokens: 20, totalTokens: 120, cachedInputTokens: 60, reasoningTokens: 4, cacheCreationInputTokens: 10 },
]) test(`legacy offline settlement preserves extended receipt usage, cache-write=${usage.cacheCreationInputTokens ?? 0}`, async () => {
  const result = await runLegacyReplayCheck(usage);
  assert.equal(result.proofs.length, 2);
  assert.ok(result.proofs.every(proof => proof.offlineReservationSettled && proof.requestHashesUnchanged));
});

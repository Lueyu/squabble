import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { and, eq } from 'drizzle-orm';
import { loadGuardVersions, withFullGuardFixture, prepareGuardRun } from '../../../scripts/fixtures/w2-track4/full-guard-benchmark';
import { councilSessions } from '../../database/council.schema';
import { councilResearchTasks } from '../../database/research-workflow.schema';
import type { CouncilMember } from '../../../shared/council.interface';

// B owns a frozen running task and a committed fake model intent while A really completes.
test('a parallel workflow sibling completing and advancing shared progress does not invalidate the selected task guard', async () => {
  const versions = loadGuardVersions();
  try {
    await withFullGuardFixture(async f => {
      const members: CouncilMember[] = [
        { id: 'analyst', name: 'Analyst', role: 'researcher', model: 'fast', connectionId: f.connection.id, instructions: '' },
        { id: 'lead', name: 'Lead', role: 'manager', model: 'fast', connectionId: f.connection.id, instructions: '' },
      ];
      let release = () => {};
      let started = () => {};
      const hold = new Promise<void>(resolve => { release = resolve; });
      const firstModelStarted = new Promise<void>(resolve => { started = resolve; });
      const b = await prepareGuardRun(f, versions.after, 'workflow', { members, member: members[1], position: 1,
        beforeModel: async call => { if (call === 1) { started(); await hold; } } });
      const a = await prepareGuardRun(f, versions.after, 'workflow', { members, member: members[0], position: 0, sharedRow: b.row });
      const pendingB = b.invoke().then(value => ({ value, error: null }), (error: unknown) => ({ value: null, error }));
      try {
        assert.equal(await Promise.race([firstModelStarted.then(() => true), pendingB.then(result => { if (result.error) throw result.error; return false; })]), true);
        const completedA = await a.invoke();
        assert.equal((await a.journal.read(f.owner, completedA.runId)).state, 'accepted');
        await f.db.update(councilResearchTasks).set({ state: 'accepted', acceptedAttemptId: a.attempt.id,
          attempts: [{ ...a.attempt, state: 'succeeded' }] }).where(and(eq(councilResearchTasks.owner, f.owner), eq(councilResearchTasks.id, a.task.id)));
        const [current] = await f.db.select().from(councilSessions).where(eq(councilSessions.id, b.row.id));
        assert.ok(current?.checkpoint);
        await f.db.update(councilSessions).set({ checkpoint: { ...current.checkpoint, nextTurn: 1,
          inflight: { id: randomUUID(), turn: 0, revision: current.revision } } }).where(eq(councilSessions.id, current.id));
        release();
        const completedB = await pendingB;
        if (completedB.error) throw completedB.error;
        assert.ok(completedB.value);
        assert.equal((await b.journal.read(f.owner, completedB.value.runId)).state, 'accepted');
        assert.equal(a.modelCalls(), 6); assert.equal(b.modelCalls(), 6);
        assert.equal(a.validationCallbacks(), 1); assert.equal(b.validationCallbacks(), 1);
      } finally { release(); await pendingB; }
    }, 50);
  } finally { versions.cleanup(); }
});

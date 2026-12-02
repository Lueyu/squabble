import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CouncilMember } from '../../../shared/council.interface';
import { proposeCouncilTaskPlan, validateCouncilTaskPlan } from './council.planner';

const MEMBERS: CouncilMember[] = [
  { id: 'fin-analyst', name: 'Fin', role: 'researcher', model: 'slow', instructions: 'Audit financials', researchFocus: ['financials'] },
  { id: 'biz-analyst', name: 'Biz', role: 'researcher', model: 'slow', instructions: 'Analyze moat', researchFocus: ['business', 'valuation'] },
  { id: 'skeptic', name: 'Bear', role: 'challenger', model: 'slow', instructions: 'Challenge thesis' },
  { id: 'pm-lead', name: 'Lead', role: 'manager', model: 'slow', instructions: 'Synthesize decision' },
];

test('validateCouncilTaskPlan topologically orders valid DAGs regardless of emission order and rejects cycles or orphaned branches', () => {
  const validUnordered = {
    tasks: [
      { key: 'summary', dependencies: ['financials', 'valuation', 'challenge'], memberId: 'pm-lead' },
      { key: 'challenge', dependencies: ['valuation'], memberId: 'skeptic' },
      { key: 'valuation', dependencies: ['financials'], memberId: 'biz-analyst' },
      { key: 'financials', dependencies: [], memberId: 'fin-analyst' },
    ],
  };
  const res = validateCouncilTaskPlan(validUnordered, MEMBERS);
  assert.equal(res.ok, true);
  assert.deepEqual(res.tasks.map(t => t.key), ['financials', 'valuation', 'challenge', 'summary']);
  assert.deepEqual(res.tasks.map(t => t.position), [0, 1, 2, 3]);

  const cyclicAndIllegal = {
    tasks: [
      { key: 'financials', dependencies: ['valuation'], memberId: 'pm-lead' },
      { key: 'valuation', dependencies: ['financials'], memberId: 'biz-analyst' },
      { key: 'business', dependencies: [], memberId: 'fin-analyst' },
      { key: 'summary', dependencies: ['financials', 'valuation'], memberId: 'pm-lead' },
    ],
  };
  const bad = validateCouncilTaskPlan(cyclicAndIllegal, MEMBERS);
  assert.equal(bad.ok, false);
  const codes = new Set(bad.diagnostics.map(d => d.code));
  assert.ok(codes.has('TASK_CYCLE'));
  assert.ok(codes.has('MANAGER_ON_RESEARCH_NODE'));
  assert.ok(codes.has('SUMMARY_NOT_TERMINAL'));
});

test('proposeCouncilTaskPlan repairs an invalid initial plan in 1 shot and falls back deterministically on persistent failure', async () => {
  let calls = 0;
  const repaired = await proposeCouncilTaskPlan({
    goal: 'comprehensive',
    ticker: 'AAPL',
    members: MEMBERS,
    generateJson: async (_messages, purpose) => {
      calls += 1;
      if (purpose === 'council-dag-planner') {
        return {
          tasks: [
            { key: 'financials', dependencies: ['challenge'], memberId: 'fin-analyst' },
            { key: 'challenge', dependencies: ['financials'], memberId: 'skeptic' },
            { key: 'summary', dependencies: ['financials', 'challenge'], memberId: 'pm-lead' },
          ],
        };
      }
      return {
        tasks: [
          { key: 'financials', dependencies: [], memberId: 'fin-analyst' },
          { key: 'challenge', dependencies: ['financials'], memberId: 'skeptic' },
          { key: 'summary', dependencies: ['financials', 'challenge'], memberId: 'pm-lead' },
        ],
      };
    },
  });
  assert.equal(calls, 2);
  assert.equal(repaired.source, 'llm_repaired');
  assert.ok(repaired.repairDiagnostics.some(d => d.code === 'TASK_CYCLE'));
  assert.deepEqual(repaired.tasks.map(t => t.key), ['financials', 'challenge', 'summary']);

  let failCalls = 0;
  const fallback = await proposeCouncilTaskPlan({
    goal: 'valuation',
    ticker: 'MSFT',
    members: MEMBERS,
    generateJson: async () => {
      failCalls += 1;
      return { tasks: [{ key: 'summary', dependencies: [], memberId: 'pm-lead' }] };
    },
  });
  assert.equal(failCalls, 2, 'at most 1 initial + 1 repair call');
  assert.equal(fallback.source, 'deterministic_fallback');
  assert.deepEqual(fallback.tasks.map(t => t.key), ['financials', 'valuation', 'challenge', 'summary']);
});

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { TeamSemanticConfig } from '../../../shared/team-workspace.interface';
import {
  buildBlueprintPlannerMessages,
  buildBlueprintRepairMessages,
  buildDeterministicFallbackBlueprint,
  evaluateCandidateBlueprint,
  inferRoleTaskKind,
} from './team-blueprint-planner.rules';

function makeConfig(): {
  config: TeamSemanticConfig;
  leadId: string;
  finId: string;
  valId: string;
  chalId: string;
} {
  const leadId = randomUUID();
  const finId = randomUUID();
  const valId = randomUUID();
  const chalId = randomUUID();
  const sharedFriendId = randomUUID();
  const sharedVersionId = randomUUID();
  const distinctFriendId = randomUUID();
  const distinctVersionId = randomUUID();
  const leadFriendId = randomUUID();
  const leadVersionId = randomUUID();

  const config: TeamSemanticConfig = {
    schemaVersion: 1,
    departments: [],
    defaults: { leadRoleId: leadId, parallelism: 2 },
    roles: [
      {
        id: leadId,
        agentId: leadFriendId,
        agentVersionId: leadVersionId,
        departmentId: null,
        participation: 'enabled',
        responsibility: '主持汇总最终投资结论',
        expectedOutput: '综合投资建议与风险清单',
        executor: { executionMode: 'model', connectionId: randomUUID(), model: 'fixture', settings: {} },
        allowedToolIds: [],
        sourceGrantIds: [],
      },
      {
        id: finId,
        agentId: sharedFriendId,
        agentVersionId: sharedVersionId,
        departmentId: null,
        participation: 'enabled',
        responsibility: '审计三年财务报表与自由现金流质量',
        expectedOutput: '经核验的营收与现金流明细',
        executor: { executionMode: 'model', connectionId: randomUUID(), model: 'fixture', settings: {} },
        allowedToolIds: ['search_data_library'],
        sourceGrantIds: [],
      },
      {
        id: valId,
        agentId: distinctFriendId,
        agentVersionId: distinctVersionId,
        departmentId: null,
        participation: 'enabled',
        responsibility: '构建估值倍数与DCF敏感性区间',
        expectedOutput: '估值上下限及关键假设',
        executor: { executionMode: 'model', connectionId: randomUUID(), model: 'fixture', settings: {} },
        allowedToolIds: ['get_valuation'],
        sourceGrantIds: [],
      },
      {
        id: chalId,
        agentId: sharedFriendId,
        agentVersionId: sharedVersionId,
        departmentId: null,
        participation: 'enabled',
        responsibility: '红队反方质疑与下行风险压力测试',
        expectedOutput: '反方论据与证伪条件',
        executor: { executionMode: 'model', connectionId: randomUUID(), model: 'fixture', settings: {} },
        allowedToolIds: [],
        sourceGrantIds: [],
      },
    ],
    relations: [
      { id: randomUUID(), fromRoleId: chalId, toRoleId: finId, kind: 'reviews', responsibilityScope: 'Review fin' },
      { id: randomUUID(), fromRoleId: chalId, toRoleId: valId, kind: 'reviews', responsibilityScope: 'Review val' },
    ],
  };

  return { config, leadId, finId, valId, chalId };
}

test('inferRoleTaskKind classifies Chinese and English specialist duties deterministically', () => {
  assert.equal(inferRoleTaskKind('审计现金流与资产负债表', '财务核验'), 'financials');
  assert.equal(inferRoleTaskKind('DCF multiple model', 'Valuation range'), 'valuation');
  assert.equal(inferRoleTaskKind('Red team bear thesis', 'Downside risks'), 'challenge');
  assert.equal(inferRoleTaskKind('行业竞争格局与护城河分析', '商业拆解'), 'business');
  assert.equal(inferRoleTaskKind('Supply-chain patent check', 'Notes'), 'specialist');
});

test('evaluateCandidateBlueprint rejects cycles, lead specialist assignment, and same-friend independent review', () => {
  const { config, leadId, finId, valId, chalId } = makeConfig();
  const invalid = {
    schemaVersion: 1,
    works: [
      {
        workId: 'fin_audit',
        roleId: finId,
        taskKind: 'financials',
        objective: 'Audit cash flow',
        expectedOutput: 'Cash flow table',
        dependencyWorkIds: ['val_model'],
        // chalId shares sharedFriendId with finId -> INDEPENDENT_REVIEW_SAME_FRIEND
        reviewerRoleId: chalId,
        reviewMode: 'independent',
      },
      {
        workId: 'val_model',
        roleId: valId,
        taskKind: 'valuation',
        objective: 'Value equity',
        expectedOutput: 'Range',
        dependencyWorkIds: ['fin_audit'],
        reviewerRoleId: valId,
        reviewMode: 'self_check',
      },
      {
        workId: 'illegal_lead',
        roleId: leadId,
        taskKind: 'specialist',
        objective: 'Lead doing specialist work',
        expectedOutput: 'Notes',
        dependencyWorkIds: [],
        reviewerRoleId: leadId,
        reviewMode: 'self_check',
      },
    ],
    summary: {
      reviewerRoleId: leadId,
      reviewMode: 'self_check',
      expectedOutput: 'Final memo',
    },
  };

  const result = evaluateCandidateBlueprint(config, invalid, {
    objective: 'Evaluate 600519 earnings durability',
    expectedSummaryOutput: 'Decision memo',
  });
  assert.equal(result.ok, false);
  const codes = new Set(result.diagnostics.map(d => d.code));
  assert.ok(codes.has('WORK_CYCLE'), 'must catch cyclic dependencyWorkIds');
  assert.ok(codes.has('LEAD_WORK_NOT_ALLOWED'), 'must forbid lead seat on research work');
  assert.ok(codes.has('INDEPENDENT_REVIEW_SAME_FRIEND'), 'must forbid independent review by same persistent friend');

  const initialMsgs = buildBlueprintPlannerMessages(config, { objective: 'Evaluate 600519' });
  const repairMsgs = buildBlueprintRepairMessages(initialMsgs, invalid, result.diagnostics);
  assert.equal(repairMsgs.length, 4);
  assert.match(repairMsgs[3].content, /WORK_CYCLE/u);
  assert.match(repairMsgs[3].content, /INDEPENDENT_REVIEW_SAME_FRIEND/u);
});

test('buildDeterministicFallbackBlueprint produces a valid acyclic blueprint respecting review friend separation and solo lead teams', () => {
  const { config, finId, valId, chalId } = makeConfig();
  const fallback = buildDeterministicFallbackBlueprint(config, {
    objective: 'Evaluate 600519 earnings durability',
    expectedSummaryOutput: 'Decision memo',
  });

  const evaluated = evaluateCandidateBlueprint(config, fallback, {
    objective: 'Evaluate 600519 earnings durability',
    expectedSummaryOutput: 'Decision memo',
  });
  assert.equal(evaluated.ok, true, 'fallback blueprint must always pass static compiler without blocking diagnostics');

  const finWork = fallback.works.find(w => w.roleId === finId)!;
  const valWork = fallback.works.find(w => w.roleId === valId)!;
  const chalWork = fallback.works.find(w => w.roleId === chalId);
  // chalId shares sharedFriendId with finId, so fallback excludes chalId from executing a second seat
  // AND excludes chalId from independently reviewing valId (since sharedFriendId is already occupied by finId)!
  assert.equal(chalWork, undefined, 'duplicate persistent friend seat is omitted so commission compilation stays valid');
  assert.equal(finWork.reviewMode, 'self_check');
  assert.equal(valWork.reviewMode, 'self_check');
  assert.deepEqual(valWork.dependencyWorkIds, [finWork.workId]);

  // When chalId has its own distinct persistent friend, both chalWork and independent review activate cleanly.
  const distinctChalConfig: TeamSemanticConfig = {
    ...config,
    roles: config.roles.map(r => r.id === chalId ? { ...r, agentId: randomUUID(), agentVersionId: randomUUID() } : r),
  };
  const fullFallback = buildDeterministicFallbackBlueprint(distinctChalConfig, {
    objective: 'Evaluate 600519 earnings durability',
    expectedSummaryOutput: 'Decision memo',
  });
  const fullEval = evaluateCandidateBlueprint(distinctChalConfig, fullFallback, {
    objective: 'Evaluate 600519 earnings durability',
    expectedSummaryOutput: 'Decision memo',
  });
  assert.equal(fullEval.ok, true);
  assert.equal(fullFallback.works.length, 3);
  assert.equal(fullFallback.works.find(w => w.roleId === valId)?.reviewMode, 'independent');
  assert.deepEqual(
    fullFallback.works.find(w => w.roleId === chalId)?.dependencyWorkIds,
    [fullFallback.works.find(w => w.roleId === valId)!.workId],
  );

  // Solo lead-only team produces works: [] + summary and compiles cleanly.
  const soloConfig: TeamSemanticConfig = {
    ...config,
    roles: [config.roles[0]],
    relations: [],
  };
  const soloFallback = buildDeterministicFallbackBlueprint(soloConfig, { objective: 'Solo check' });
  assert.equal(soloFallback.works.length, 0);
  const soloEval = evaluateCandidateBlueprint(soloConfig, soloFallback, {
    objective: 'Solo check',
    expectedSummaryOutput: 'Summary',
  });
  assert.equal(soloEval.ok, true);
  assert.equal(soloEval.compiled.minimumCallCount, 2);
});

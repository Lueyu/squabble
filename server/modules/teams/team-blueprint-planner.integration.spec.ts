import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { eq } from 'drizzle-orm';
import { makeTeamFixture } from './team-test.fixture';
import { TeamWorkPlanPreviewService } from './team-work-plan-preview.service';
import { TeamBlueprintPlannerService } from './team-blueprint-planner.service';
import { teamCommissions, teamDrafts, teamVersions } from '../../database/teams.schema';
import type { LlmService } from '../research-core/llm.service';
import type { TeamSemanticConfig } from '../../../shared/team-workspace.interface';

const databaseUrl = process.env.TEAM_TEST_DATABASE_URL;

test('bounded blueprint planner enforces semanticRevision CAS, repairs cyclic proposals without mutating drafts, and compiles into a publishable blueprint commission', { skip: !databaseUrl }, async () => {
  const f = await makeTeamFixture();
  try {
    const created = await f.service.create(f.owner, { requestKey: randomUUID(), name: 'Bounded planner team' });
    const [leadId, finId, valId] = [randomUUID(), randomUUID(), randomUUID()];
    const baseConfig: TeamSemanticConfig = {
      schemaVersion: 1,
      departments: [],
      defaults: { leadRoleId: leadId, parallelism: 2 },
      roles: [
        {
          id: leadId,
          departmentId: null,
          participation: 'enabled',
          responsibility: 'Lead synthesis and final investment memo',
          expectedOutput: 'Investment memo with explicit citations',
          executor: { executionMode: 'model', connectionId: f.connection.id, model: 'fixture', settings: {} },
          allowedToolIds: [],
          sourceGrantIds: [],
        },
        {
          id: finId,
          departmentId: null,
          participation: 'enabled',
          responsibility: 'Audit revenue quality and operating cash flow',
          expectedOutput: 'Verified cash flow table',
          executor: { executionMode: 'model', connectionId: f.connection.id, model: 'fixture', settings: {} },
          allowedToolIds: ['search_data_library'],
          sourceGrantIds: [],
        },
        {
          id: valId,
          departmentId: null,
          participation: 'enabled',
          responsibility: 'Build valuation multiple scenarios from verified financials',
          expectedOutput: 'Valuation scenarios',
          executor: { executionMode: 'model', connectionId: f.connection.id, model: 'fixture', settings: {} },
          allowedToolIds: ['get_valuation'],
          sourceGrantIds: [],
        },
      ],
      relations: [
        { id: randomUUID(), fromRoleId: finId, toRoleId: valId, kind: 'reviews', responsibilityScope: 'Cross-check valuation inputs' },
      ],
    };

    const savedDraft = await f.service.save(f.owner, created.id, 'draft', {
      requestKey: randomUUID(),
      expectedSemanticRevision: created.semanticRevision,
      config: baseConfig,
    });

    let llmCalls = 0;
    const fakeLlm: Pick<LlmService, 'chatSlowJSON'> = {
      chatSlowJSON: async (messages, _owner, options) => {
        llmCalls += 1;
        assert.equal(options?.connectionId, f.connection.id, 'planner uses lead seat connectionId when configured');
        if (llmCalls === 1) {
          // Deliberately emit a cyclic + illegal lead-work candidate on attempt 1.
          return {
            tokens: 42,
            data: {
              schemaVersion: 1,
              works: [
                {
                  workId: 'fin_check',
                  roleId: finId,
                  taskKind: 'financials',
                  objective: 'Check cash flow',
                  expectedOutput: 'Cash flow notes',
                  dependencyWorkIds: ['val_range'],
                  reviewerRoleId: finId,
                  reviewMode: 'self_check',
                },
                {
                  workId: 'val_range',
                  roleId: valId,
                  taskKind: 'valuation',
                  objective: 'Compute multiples',
                  expectedOutput: 'Multiples',
                  dependencyWorkIds: ['fin_check'],
                  reviewerRoleId: finId,
                  reviewMode: 'independent',
                },
                {
                  workId: 'lead_extra',
                  roleId: leadId,
                  taskKind: 'specialist',
                  objective: 'Illegal lead specialist node',
                  expectedOutput: 'Extra',
                  dependencyWorkIds: [],
                  reviewerRoleId: leadId,
                  reviewMode: 'self_check',
                },
              ],
              summary: { reviewerRoleId: leadId, reviewMode: 'self_check', expectedOutput: 'Summary memo' },
            },
          };
        }
        const repairPrompt = messages.at(-1)?.content ?? '';
        assert.match(repairPrompt, /WORK_CYCLE/u, 'repair prompt must carry exact compiler diagnostic codes');
        assert.match(repairPrompt, /LEAD_WORK_NOT_ALLOWED/u);
        return {
          tokens: 38,
          data: {
            schemaVersion: 1,
            works: [
              {
                workId: 'fin_check',
                roleId: finId,
                taskKind: 'financials',
                objective: 'Audit free cash flow and receivables',
                expectedOutput: 'Verified cash flow breakdown',
                dependencyWorkIds: [],
                reviewerRoleId: finId,
                reviewMode: 'self_check',
              },
              {
                workId: 'val_range',
                roleId: valId,
                taskKind: 'valuation',
                objective: 'Derive bear/base/bull multiples from audited cash flow',
                expectedOutput: 'Valuation range',
                dependencyWorkIds: ['fin_check'],
                reviewerRoleId: finId,
                reviewMode: 'independent',
              },
            ],
            summary: { reviewerRoleId: leadId, reviewMode: 'self_check', expectedOutput: 'Decision memo with gaps' },
          },
        };
      },
    };

    const workPlanPreview = new TeamWorkPlanPreviewService(f.store);
    const planner = new TeamBlueprintPlannerService(f.store, workPlanPreview, fakeLlm as LlmService);

    // 1) Stale semanticRevision is rejected before touching the model.
    await assert.rejects(
      () => planner.propose(f.owner, created.id, {
        requestKey: randomUUID(),
        expectedSemanticRevision: savedDraft.semanticRevision + 1,
        objective: 'Assess AAPL FY26 free cash flow durability',
      }),
      (err: unknown) => {
        const res = (err as { getResponse?: () => { code?: string } })?.getResponse?.();
        return res?.code === 'TEAM_REVISION_CONFLICT';
      },
    );
    assert.equal(llmCalls, 0, 'stale CAS revision must fail before model call');

    // 2) Valid revision repairs cyclic proposal in 1 shot and never mutates DB rows.
    const proposal = await planner.propose(f.owner, created.id, {
      requestKey: randomUUID(),
      expectedSemanticRevision: savedDraft.semanticRevision,
      objective: 'Assess AAPL FY26 free cash flow durability',
      ticker: 'AAPL',
    });
    assert.equal(llmCalls, 2);
    assert.equal(proposal.source, 'llm_repaired');
    assert.equal(proposal.preview.structurallyValid, true);
    assert.equal(proposal.preview.dispatchable, false);
    assert.ok(proposal.preview.blueprintHash);
    assert.deepEqual(proposal.preview.work.map(w => w.workKey), ['fin_check', 'val_range', 'summary']);

    const [draftAfterPropose] = await f.db.select().from(teamDrafts).where(eq(teamDrafts.teamId, created.id));
    assert.equal(draftAfterPropose.semanticRevision, savedDraft.semanticRevision, 'propose must not mutate draft revision');
    assert.equal(draftAfterPropose.config.workBlueprint, undefined, 'propose must leave saved draft untouched until human confirmation');
    const versionsAfterPropose = await f.db.select().from(teamVersions).where(eq(teamVersions.teamId, created.id));
    assert.equal(versionsAfterPropose.length, 0);
    const commissionsAfterPropose = await f.db.select().from(teamCommissions).where(eq(teamCommissions.teamId, created.id));
    assert.equal(commissionsAfterPropose.length, 0);

    // 3) Human confirms proposedConfig -> publishes -> creates formal `planMode: 'blueprint'` commission!
    const confirmedDraft = await f.service.save(f.owner, created.id, 'draft', {
      requestKey: randomUUID(),
      expectedSemanticRevision: savedDraft.semanticRevision,
      config: proposal.proposedConfig,
    });
    const pubPreview = await f.versions.publishPreview(f.owner, created.id, {
      requestKey: randomUUID(),
      expectedSemanticRevision: confirmedDraft.semanticRevision,
    });
    const published = await f.versions.publish(f.owner, created.id, {
      requestKey: randomUUID(),
      previewId: pubPreview.previewId,
      previewHash: pubPreview.previewHash,
    });
    const account = await f.account();
    const bindPreview = await f.versions.bindingPreview(f.owner, created.id, {
      requestKey: randomUUID(),
      action: 'assign',
      accountId: account.id,
      teamVersionId: published.version.id,
      expectedBindingRevision: 0,
      expectedAccountBindingId: null,
      executionChoice: 'keep_confirmed_rules',
      acknowledgePendingReapproval: true,
    });
    const bound = await f.versions.binding(f.owner, created.id, {
      requestKey: randomUUID(),
      previewId: bindPreview.previewId,
      previewHash: bindPreview.previewHash,
    });

    const commPreview = await f.commissions.preview(f.owner, created.id, {
      planMode: 'blueprint',
      requestKey: randomUUID(),
      teamVersionId: published.version.id,
      bindingId: bound.binding!.id,
      expectedBindingRevision: bound.team.bindingRevision,
      objective: 'Assess AAPL FY26 free cash flow durability',
      dataCutoffAt: null,
      deadlineAt: new Date(Date.now() + 3_600_000).toISOString(),
      inputRefs: [],
      budget: {
        budgetMode: 'cost_and_calls',
        ceiling: { amount: '1', currency: 'USD' },
        callLimit: proposal.preview.minimumCallCount!,
        paidRevisionLimit: 0,
      },
    });
    const createdComm = await f.commissions.create(f.owner, created.id, {
      requestKey: randomUUID(),
      previewId: commPreview.previewId,
      previewHash: commPreview.previewHash,
    });
    const [commRow] = await f.db.select().from(teamCommissions).where(eq(teamCommissions.id, createdComm.commissionId));
    assert.equal(commRow.plan.workPlanProof?.mode, 'blueprint_v1');
    assert.equal(commRow.plan.workPlanProof?.blueprintHash, proposal.preview.blueprintHash);
    assert.deepEqual(commRow.plan.work.map(w => w.taskKind), ['financials', 'valuation', 'summary']);
    assert.deepEqual(commRow.plan.work[1].dependencyWorkKeys, [commRow.plan.work[0].workKey]);
    assert.deepEqual(commRow.plan.work[2].dependencyWorkKeys, [commRow.plan.work[0].workKey, commRow.plan.work[1].workKey].sort());

    // 4) Model outage falls back deterministically to static blueprint when allowFallback !== false.
    const offlinePlanner = new TeamBlueprintPlannerService(
      f.store,
      workPlanPreview,
      { chatSlowJSON: async () => { throw new Error('GATEWAY_503'); } } as unknown as LlmService,
    );
    const fallbackProposal = await offlinePlanner.propose(f.owner, created.id, {
      requestKey: randomUUID(),
      expectedSemanticRevision: confirmedDraft.semanticRevision,
      objective: 'Fallback check on gateway outage',
    });
    assert.equal(fallbackProposal.source, 'deterministic_fallback');
    assert.equal(fallbackProposal.preview.structurallyValid, true);
    assert.match(fallbackProposal.fallbackReason ?? '', /MODEL_UNAVAILABLE:GATEWAY_503/u);
  } finally {
    await f.dispose();
  }
});

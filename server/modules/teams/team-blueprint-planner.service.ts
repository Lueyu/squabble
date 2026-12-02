import { registeredPrompt } from '../research-core/prompt-registry';
import { Injectable } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { teamDrafts } from '../../database/teams.schema';
import { LlmService } from '../research-core/llm.service';
import { TeamStore } from './team-store';
import { parseTeam, requestKeySchema, revisionSchema, teamError } from './team-contract';
import { semanticSchema, validateTeamGraph } from './team-graph';
import { TeamWorkPlanPreviewService } from './team-work-plan-preview.service';
import {
  candidateBlueprintSchema,
  buildBlueprintPlannerMessages,
  buildBlueprintRepairMessages,
  buildDeterministicFallbackBlueprint,
  evaluateCandidateBlueprint,
} from './team-blueprint-planner.rules';
import type { BlueprintDiagnostic } from '../../../shared/team-work-blueprint.interface';
import type { TeamSemanticConfig, TeamWorkPlanProposeResult } from '../../../shared/team-workspace.interface';

const workPlanProposeInputSchema = z.object({
  requestKey: requestKeySchema,
  expectedSemanticRevision: revisionSchema,
  objective: z.string().trim().min(1).max(4000),
  ticker: z.string().trim().min(1).max(20).optional(),
  expectedSummaryOutput: z.string().trim().min(1).max(2000).optional(),
  config: semanticSchema.optional(),
  allowFallback: z.boolean().optional(),
}).strict();

/**
 * Bounded dynamic DAG planner for team research blueprints.
 *
 * Stage 1: Model proposes a TeamWorkBlueprint against available seats and review relations.
 * Stage 2: Pure static compiler validates DAG acyclicity, participant/work ceilings and
 *          independent-review separation of duties; feeds diagnostics back for at most 1 repair.
 * Stage 3: Falls back to a deterministic static blueprint when allowed.
 * Stage 4: Returns structural preview (`dispatchable: false`) for human confirmation; never
 *          mutates team drafts, published versions or commissions automatically.
 */
@Injectable()
export class TeamBlueprintPlannerService {
  constructor(
    private readonly store: TeamStore,
    private readonly workPlans: TeamWorkPlanPreviewService,
    private readonly llm: LlmService,
  ) {}

  async propose(owner: string, id: string, input: unknown, signal?: AbortSignal): Promise<TeamWorkPlanProposeResult> {
    const request = parseTeam(workPlanProposeInputSchema, input);
    await this.store.team(this.store.db, owner, id);
    const [draft] = await this.store.db.select().from(teamDrafts).where(eq(teamDrafts.teamId, id));
    if (!draft) teamError('TEAM_REFERENCE_NOT_FOUND');
    this.store.revision(draft.semanticRevision, request.expectedSemanticRevision);

    const baseConfig: TeamSemanticConfig = request.config ?? draft.config;
    validateTeamGraph(baseConfig);
    if (!baseConfig.defaults.leadRoleId || !baseConfig.roles.some(role => role.id === baseConfig.defaults.leadRoleId)) {
      teamError('TEAM_PLAN_INVALID', 'Choose the team lead who owns the summary before proposing a blueprint', {
        field: 'defaults.leadRoleId',
        issues: [{ code: 'LEAD_REQUIRED', field: 'defaults.leadRoleId', workId: null, roleId: null, relationId: null }],
      });
    }

    const compileContext = {
      objective: request.objective,
      expectedSummaryOutput: request.expectedSummaryOutput ?? '',
    };
    const initialMessages = buildBlueprintPlannerMessages(baseConfig, {
      objective: request.objective,
      ticker: request.ticker,
      expectedSummaryOutput: request.expectedSummaryOutput,
    });
    const taskId = `team-plan:${id}:${request.requestKey}`;

    const leadRole = baseConfig.roles.find(role => role.id === baseConfig.defaults.leadRoleId);
    const connectionId = leadRole?.executor?.executionMode === 'model' ? leadRole.executor.connectionId : undefined;

    let repairDiagnostics: BlueprintDiagnostic[] = [];
    let fallbackReason: string | null = null;

    try {
      const initialResp = await this.llm.chatSlowJSON(initialMessages, owner, {
        ...(connectionId ? { connectionId } : {}),
        taskId,
        promptVersion: registeredPrompt('teams.blueprint-planner').promptVersion,
        purpose: 'team-blueprint-planner',
        structuredOutput: { name: 'team_blueprint', schema: candidateBlueprintSchema },
        maxOutputTokens: 1600,
        retryPolicy: 'none',
        signal,
      });
      const initialRaw = initialResp.data;
      const firstEval = evaluateCandidateBlueprint(baseConfig, initialRaw, compileContext);
      if (firstEval.ok && firstEval.blueprint) {
        const proposedConfig: TeamSemanticConfig = { ...baseConfig, workBlueprint: firstEval.blueprint };
        return {
          source: 'llm',
          blueprint: firstEval.blueprint,
          proposedConfig,
          preview: this.workPlans.compile(request.requestKey, draft.semanticRevision, proposedConfig),
          repairDiagnostics: [],
          fallbackReason: null,
          requestKey: request.requestKey,
        };
      }

      const firstDiagnostics = firstEval.diagnostics ?? [];
      repairDiagnostics = firstDiagnostics;
      const repairMessages = buildBlueprintRepairMessages(initialMessages, initialRaw, firstDiagnostics);
      const repairedResp = await this.llm.chatSlowJSON(repairMessages, owner, {
        ...(connectionId ? { connectionId } : {}),
        taskId,
        promptVersion: registeredPrompt('teams.blueprint-repair').promptVersion,
        purpose: 'team-blueprint-planner-repair',
        structuredOutput: { name: 'team_blueprint', schema: candidateBlueprintSchema },
        maxOutputTokens: 1600,
        retryPolicy: 'none',
        signal,
      });
      const repairedEval = evaluateCandidateBlueprint(baseConfig, repairedResp.data, compileContext);
      if (repairedEval.ok && repairedEval.blueprint) {
        const proposedConfig: TeamSemanticConfig = { ...baseConfig, workBlueprint: repairedEval.blueprint };
        return {
          source: 'llm_repaired',
          blueprint: repairedEval.blueprint,
          proposedConfig,
          preview: this.workPlans.compile(request.requestKey, draft.semanticRevision, proposedConfig),
          repairDiagnostics,
          fallbackReason: null,
          requestKey: request.requestKey,
        };
      }

      const secondDiagnostics = repairedEval.diagnostics ?? [];
      repairDiagnostics = secondDiagnostics;
      fallbackReason = `COMPILER_REJECTED:${secondDiagnostics[0]?.code ?? 'TEAM_PLAN_INVALID'}`;
    } catch (error) {
      signal?.throwIfAborted();
      const code = error instanceof Error ? error.message.slice(0, 120) : 'PLANNER_UNAVAILABLE';
      fallbackReason = `MODEL_UNAVAILABLE:${code}`;
    }

    if (request.allowFallback === false) {
      const first = repairDiagnostics[0];
      teamError('TEAM_PLAN_INVALID', first?.message ?? fallbackReason ?? 'Dynamic blueprint proposal failed', {
        field: first?.field ?? 'workBlueprint',
        issues: repairDiagnostics.slice(0, 5).map(issue => ({
          code: issue.code,
          field: issue.field,
          workId: issue.workId ?? null,
          roleId: issue.roleId ?? null,
          relationId: issue.relationId ?? null,
        })),
      });
    }

    const fallbackBlueprint = buildDeterministicFallbackBlueprint(baseConfig, compileContext);
    const fallbackConfig: TeamSemanticConfig = { ...baseConfig, workBlueprint: fallbackBlueprint };
    const fallbackPreview = this.workPlans.compile(request.requestKey, draft.semanticRevision, fallbackConfig);
    if (!fallbackPreview.structurallyValid) {
      teamError('TEAM_PLAN_INVALID', fallbackPreview.issues[0]?.message ?? 'Deterministic blueprint fallback failed');
    }

    return {
      source: 'deterministic_fallback',
      blueprint: fallbackBlueprint,
      proposedConfig: fallbackConfig,
      preview: fallbackPreview,
      repairDiagnostics,
      fallbackReason,
      requestKey: request.requestKey,
    };
  }
}

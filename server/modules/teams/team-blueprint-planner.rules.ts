/**
 * Pure guardrails, deterministic fallback, and prompt packers for bounded dynamic
 * blueprint planning. No database, HTTP, or Nest runtime dependencies live here.
 */
import { z } from 'zod';
import type { ChatMessage } from '../research-core/llm.service';
import type { TeamRole, TeamSemanticConfig } from '../../../shared/team-workspace.interface';
import {
  TEAM_BLUEPRINT_TASK_KINDS,
  type BlueprintDiagnostic,
  type CompiledBlueprint,
  type TeamBlueprintReviewMode,
  type TeamBlueprintTaskKind,
  type TeamBlueprintWork,
  type TeamWorkBlueprint,
} from '../../../shared/team-work-blueprint.interface';
import { compileWorkBlueprint, diagnoseWorkBlueprint, SUMMARY_WORK_ID, WARNING_CODES } from './team-work-blueprint';

const candidateWorkSchema = z.object({
  workId: z.string().trim().min(1).max(64),
  roleId: z.string().trim().min(1).max(100),
  taskKind: z.enum(TEAM_BLUEPRINT_TASK_KINDS),
  objective: z.string().trim().min(1).max(2000),
  expectedOutput: z.string().trim().min(1).max(2000),
  dependencyWorkIds: z.array(z.string().trim().min(1).max(64)).max(5),
  reviewerRoleId: z.string().trim().min(1).max(100),
  reviewMode: z.enum(['independent', 'self_check']),
}).strict();

export const candidateBlueprintSchema = z.object({
  schemaVersion: z.literal(1).optional().default(1),
  works: z.array(candidateWorkSchema).max(10),
  summary: z.object({
    reviewerRoleId: z.string().trim().min(1).max(100),
    reviewMode: z.enum(['independent', 'self_check']),
    expectedOutput: z.string().trim().min(1).max(2000),
  }).strict(),
}).strict();

export interface BlueprintCandidateEvaluation {
  ok: boolean;
  blueprint?: TeamWorkBlueprint;
  compiled?: CompiledBlueprint;
  warnings?: BlueprintDiagnostic[];
  diagnostics?: BlueprintDiagnostic[];
}

export function inferRoleTaskKind(responsibility: string, expectedOutput: string): TeamBlueprintTaskKind {
  const combined = `${responsibility} ${expectedOutput}`.toLowerCase();
  if (/(财务|会计|报表|现金流|利润|营收|financial|accounting|cash\s*flow|earnings|balance\s*sheet)/u.test(combined)) {
    return 'financials';
  }
  if (/(估值|倍数|贴现|市值|赔率|valuation|dcf|multiple|intrinsic)/u.test(combined)) {
    return 'valuation';
  }
  if (/(质疑|反方|风险|红队|压力测试|挑刺|challenge|bear|skeptic|downside|red\s*team)/u.test(combined)) {
    return 'challenge';
  }
  if (/(商业|护城河|行业|竞争|格局|产品|渠道|business|moat|competitive|industry|market)/u.test(combined)) {
    return 'business';
  }
  return 'specialist';
}

function canIndependentlyReview(config: TeamSemanticConfig, reviewer: TeamRole | undefined, target: TeamRole): boolean {
  if (!reviewer || reviewer.id === target.id || reviewer.participation !== 'enabled') return false;
  if (target.agentId && reviewer.agentId && target.agentId === reviewer.agentId) return false;
  return config.relations.some(rel => rel.kind === 'reviews' && rel.fromRoleId === reviewer.id && rel.toRoleId === target.id);
}

/**
 * Deterministic static blueprint compiler fallback when the model planner is unavailable
 * or fails structural repair. Preserves hard compiler ceilings (<= 5 works, <= 6 seats, DAG).
 */
export function buildDeterministicFallbackBlueprint(
  config: TeamSemanticConfig,
  context: { objective: string; expectedSummaryOutput?: string },
): TeamWorkBlueprint {
  const leadId = config.defaults.leadRoleId;
  const roleById = new Map(config.roles.map(role => [role.id, role]));
  const lead = leadId ? roleById.get(leadId) : undefined;
  const seenAgentIds = new Set<string>(lead?.agentId ? [lead.agentId] : []);
  const enabledSpecialists: TeamRole[] = [];
  for (const role of config.roles) {
    if (role.participation !== 'enabled' || role.id === leadId) continue;
    if (role.agentId && seenAgentIds.has(role.agentId)) continue;
    if (role.agentId) seenAgentIds.add(role.agentId);
    enabledSpecialists.push(role);
    if (enabledSpecialists.length >= 5) break;
  }

  const participants = new Set<string>(lead ? [lead.id] : []);
  for (const role of enabledSpecialists) participants.add(role.id);

  const pickReview = (target: TeamRole): { reviewerRoleId: string; reviewMode: TeamBlueprintReviewMode } => {
    const candidateEdges = config.relations.filter(rel => rel.kind === 'reviews' && rel.toRoleId === target.id);
    for (const edge of candidateEdges) {
      const reviewer = roleById.get(edge.fromRoleId);
      if (!canIndependentlyReview(config, reviewer, target)) continue;
      if (!participants.has(reviewer!.id)) {
        if (participants.size >= 6) continue;
        if (reviewer!.agentId && seenAgentIds.has(reviewer!.agentId)) continue;
      }
      participants.add(reviewer!.id);
      if (reviewer!.agentId) seenAgentIds.add(reviewer!.agentId);
      return { reviewerRoleId: reviewer!.id, reviewMode: 'independent' };
    }
    return { reviewerRoleId: target.id, reviewMode: 'self_check' };
  };

  const preliminary = enabledSpecialists.map((role, idx) => {
    const taskKind = inferRoleTaskKind(role.responsibility, role.expectedOutput);
    const workId = `work_${idx + 1}_${taskKind}`;
    const review = pickReview(role);
    return {
      workId,
      roleId: role.id,
      taskKind,
      objective: role.responsibility.trim() || context.objective.trim() || `Research item ${idx + 1}`,
      expectedOutput: role.expectedOutput.trim() || 'Cited evidence delivery',
      reviewerRoleId: review.reviewerRoleId,
      reviewMode: review.reviewMode,
    };
  });

  const foundationIds = preliminary
    .filter(item => item.taskKind === 'financials' || item.taskKind === 'business' || item.taskKind === 'specialist')
    .map(item => item.workId);
  const valuationIds = preliminary.filter(item => item.taskKind === 'valuation').map(item => item.workId);

  const works: TeamBlueprintWork[] = preliminary.map(item => {
    let dependencyWorkIds: string[] = [];
    if (item.taskKind === 'valuation') {
      dependencyWorkIds = foundationIds.filter(id => id !== item.workId);
    } else if (item.taskKind === 'challenge') {
      const basis = valuationIds.length ? valuationIds : foundationIds;
      dependencyWorkIds = basis.filter(id => id !== item.workId);
    }
    return { ...item, dependencyWorkIds };
  });

  const summaryReview = lead ? pickReview(lead) : { reviewerRoleId: leadId ?? '', reviewMode: 'self_check' as const };
  const defaultSummaryOutput = context.expectedSummaryOutput?.trim()
    || lead?.expectedOutput.trim()
    || 'Synthesize verified findings, explicit conflicts, and data gaps.';

  return {
    schemaVersion: 1,
    works,
    summary: {
      reviewerRoleId: summaryReview.reviewerRoleId,
      reviewMode: summaryReview.reviewMode,
      expectedOutput: defaultSummaryOutput,
    },
  };
}

export function evaluateCandidateBlueprint(
  baseConfig: TeamSemanticConfig,
  rawCandidate: unknown,
  compileContext: { objective: string; expectedSummaryOutput: string },
): BlueprintCandidateEvaluation {
  const parsed = candidateBlueprintSchema.safeParse(rawCandidate);
  if (!parsed.success) {
    const diagnostics: BlueprintDiagnostic[] = parsed.error.issues.slice(0, 8).map(issue => ({
      code: 'SCHEMA_INVALID',
      field: issue.path.join('.') || 'workBlueprint',
      message: issue.message,
    }));
    return {
      ok: false,
      diagnostics: diagnostics.length
        ? diagnostics
        : [{ code: 'SCHEMA_INVALID', field: 'workBlueprint', message: 'Planner output failed blueprint schema validation.' }],
    };
  }

  const blueprint: TeamWorkBlueprint = {
    schemaVersion: 1,
    works: parsed.data.works.map(work => ({
      ...work,
      dependencyWorkIds: [...new Set(work.dependencyWorkIds)],
    })),
    summary: parsed.data.summary,
  };

  const merged: TeamSemanticConfig = { ...baseConfig, workBlueprint: blueprint };
  const allDiagnostics = diagnoseWorkBlueprint(merged);
  const blocking = allDiagnostics.filter(item => !WARNING_CODES.has(item.code));
  if (blocking.length > 0) {
    return { ok: false, diagnostics: blocking };
  }

  try {
    const compiled = compileWorkBlueprint(merged, compileContext);
    const roleById = new Map(baseConfig.roles.map(role => [role.id, role]));
    const agentOwners = new Map<string, string>();
    for (const roleId of compiled.participantRoleIds) {
      const agentId = roleById.get(roleId)?.agentId;
      if (!agentId) continue;
      const existingRole = agentOwners.get(agentId);
      if (existingRole && existingRole !== roleId) {
        return {
          ok: false,
          diagnostics: [{
            code: 'DUPLICATE_PARTICIPANT_FRIEND',
            field: 'works',
            roleId,
            message: 'The same persistent friend cannot occupy two participating seats in a single commission.',
          }],
        };
      }
      agentOwners.set(agentId, roleId);
    }
    return {
      ok: true,
      blueprint,
      compiled,
      warnings: allDiagnostics.filter(item => WARNING_CODES.has(item.code)),
    };
  } catch (error) {
    return {
      ok: false,
      diagnostics: [{
        code: 'TEAM_PLAN_INVALID',
        field: 'workBlueprint',
        message: error instanceof Error ? error.message : 'Blueprint compilation failed.',
      }],
    };
  }
}

export function buildBlueprintPlannerMessages(
  config: TeamSemanticConfig,
  input: { objective: string; ticker?: string; expectedSummaryOutput?: string },
): ChatMessage[] {
  const seats = config.roles.map(role => ({
    roleId: role.id,
    isLead: role.id === config.defaults.leadRoleId,
    participation: role.participation,
    friendGroupKey: role.agentId ?? null,
    responsibility: role.responsibility.slice(0, 400),
    expectedOutput: role.expectedOutput.slice(0, 300),
    allowedToolCount: role.allowedToolIds.length,
    sourceGrantCount: role.sourceGrantIds.length,
  }));
  const relations = config.relations.map(rel => ({
    fromRoleId: rel.fromRoleId,
    toRoleId: rel.toRoleId,
    kind: rel.kind,
  }));

  return [
    {
      role: 'system',
      content: [
        'You are Squabble’s bounded research-division DAG planner.',
        'Propose a JSON TeamWorkBlueprint (`{ "schemaVersion": 1, "works": [...], "summary": { ... } }`) tailored to the research objective and available seats.',
        'Hard compiler invariants (violations are rejected):',
        `1. Lead seat (${config.defaults.leadRoleId ?? 'none'}) ONLY owns the implicit "${SUMMARY_WORK_ID}" node and MUST NOT appear as any work.roleId.`,
        '2. At most 5 research items in `works`, at most 1 research item per non-lead seat, and at most 6 distinct participating seats total (including reviewers and lead).',
        '3. Every `workId` must match `/^[a-z][a-z0-9_-]{0,63}$/` and must NOT be `"summary"`.',
        '4. `dependencyWorkIds` must reference other `workId`s in `works` and form a strict DAG (no cycles or self-dependencies).',
        '5. `taskKind` must be one of: `financials`, `business`, `valuation`, `challenge`, `specialist`.',
        '6. If `reviewMode` is `"self_check"`, `reviewerRoleId` MUST equal `roleId` (or lead roleId for `summary`).',
        '7. If `reviewMode` is `"independent"`, `reviewerRoleId` MUST differ from executor, an explicit `reviews` relation `fromRoleId=reviewerRoleId -> toRoleId=executor` MUST exist in `relations`, and their `friendGroupKey` values MUST NOT match when non-null.',
        '8. Prefer assigning enabled seats whose responsibilities fit the objective; omit irrelevant seats rather than inventing busywork.',
      ].join('\n'),
    },
    {
      role: 'user',
      content: JSON.stringify({
        objective: input.objective,
        ticker: input.ticker ?? null,
        expectedSummaryOutput: input.expectedSummaryOutput ?? null,
        leadRoleId: config.defaults.leadRoleId,
        parallelism: config.defaults.parallelism,
        seats,
        relations,
      }),
    },
  ];
}

export function buildBlueprintRepairMessages(
  initialMessages: readonly ChatMessage[],
  invalidCandidate: unknown,
  diagnostics: readonly BlueprintDiagnostic[],
): ChatMessage[] {
  const serializedCandidate = (() => {
    try {
      return JSON.stringify(invalidCandidate).slice(0, 4000);
    } catch {
      return '"<unserializable>"';
    }
  })();
  return [
    ...initialMessages,
    { role: 'assistant', content: serializedCandidate },
    {
      role: 'user',
      content: JSON.stringify({
        instruction: 'Your previous TeamWorkBlueprint violated static compiler invariants. Repair every diagnostic below and return ONLY the corrected TeamWorkBlueprint JSON.',
        diagnostics: diagnostics.slice(0, 10).map(item => ({
          code: item.code,
          field: item.field,
          message: item.message,
          workId: item.workId ?? null,
          roleId: item.roleId ?? null,
        })),
      }),
    },
  ];
}

import type { CouncilMember } from '../../../shared/council.interface';
import type { TeamExecutionContext } from '../../../shared/team-workspace.interface';
import type { TaskPlan } from './council.tasks';
import { decodeStructured } from '../research-core/structured-output';
import { researchDeliverySchema, researchWorkDeliverySchema, researchValuationDeliverySchema, researchReviewSchema, researchBatchReviewSchema } from './council-model-schemas';

export const TEAM_SUMMARY_PARSER_VERSION = 'complete-json@1';

/** An upstream retry invalidates its transitive dependents, including an old accepted summary. */
export function dependentTeamWorkKeys(tasks: Array<{ workKey?: string | null; dependencyWorkKeys?: string[] }>, selected: string): Set<string> {
  const result = new Set([selected]);
  for (let pass = 0; pass < tasks.length; pass++) {
    const size = result.size;
    for (const task of tasks) if (task.workKey && task.dependencyWorkKeys?.some(key => result.has(key))) result.add(task.workKey);
    if (result.size === size) break;
  }
  return result;
}

export function parseSavedTeamResponse(saved: { data?: unknown; text?: string; parserVersion?: string; schemaName?: string; strictJsonSchema?: boolean; responseErrorCode?: string }): unknown {
  if (saved.responseErrorCode) throw new Error(saved.responseErrorCode);
  if (saved.parserVersion !== undefined && saved.parserVersion !== TEAM_SUMMARY_PARSER_VERSION) throw new Error('LLM_INVALID_JSON');
  if (saved.parserVersion === undefined && saved.data !== undefined && saved.data !== null) return saved.data;
  if (saved.schemaName) {
    const schemas = { research_work_delivery: researchWorkDeliverySchema, research_delivery: researchDeliverySchema, research_valuation_delivery: researchValuationDeliverySchema,
      research_review: researchReviewSchema, research_batch_review: researchBatchReviewSchema };
    if (!Object.hasOwn(schemas, saved.schemaName)) throw new Error('LLM_INVALID_JSON');
    const parsed = decodeStructured(saved.text ?? '', { name: saved.schemaName, schema: schemas[saved.schemaName] }, saved.strictJsonSchema === true);
    if (parsed.diagnostics.length) throw new Error('LLM_INVALID_JSON');
    return parsed.data;
  }
  if (saved.parserVersion === TEAM_SUMMARY_PARSER_VERSION) {
    const parsed = decodeStructured(saved.text ?? '');
    if (parsed.diagnostics.length) throw new Error('LLM_INVALID_JSON');
    return parsed.data;
  }
  // Unversioned receipts keep their historical extraction semantics.
  const text = (saved.text ?? '').trim().replace(/^```(?:json)?\s*/iu, '').replace(/\s*```$/u, '');
  try { return JSON.parse(text); }
  catch {
    const match = text.match(/\{[\s\S]*\}/u);
    try { if (match) return JSON.parse(match[0]); } catch { /* Keep provider text out of errors. */ }
    throw new Error('LLM_INVALID_JSON');
  }
}

/** Organization roles are preserved; the retained manager role is only an execution adapter. */
export function teamCouncilMembers(context: TeamExecutionContext): CouncilMember[] {
  return context.members.map(member => ({
    id: member.memberId, name: member.agentName ?? member.label, roleTitle: member.label,
    ...(member.avatar ? { avatar: member.avatar } : {}),
    role: member.roleId === context.plan.leadRoleId ? 'manager' : 'researcher',
    instructions: [member.agentInstructions, member.responsibility].filter(Boolean).join('\n\n'),
    ...(member.rosterAgentId ? { rosterAgentId: member.rosterAgentId, rosterAgentVersionId: member.rosterAgentVersionId } : {}),
    model: member.executor.executionMode === 'model' && member.executor.tier === 'fast' ? 'fast' : 'slow',
    ...(member.executor.executionMode === 'model'
      ? { executionMode: 'model' as const, connectionId: member.executor.connectionId }
      : member.executor.executionMode === 'a2a' ? { executionMode: 'a2a' as const, connectionId: member.executor.connectionId, a2aFingerprint: member.a2aFingerprint }
        : { executionMode: 'local' as const, agentId: member.executor.localAgentId,
          agentSettings: member.executor.settings }),
  }));
}

export function teamTaskPlan(context: TeamExecutionContext): TaskPlan[] {
  const members = new Map(context.members.map(member => [member.roleId, member.memberId]));
  return context.plan.work.map((work, position) => {
    const memberId = members.get(work.roleId), reviewerMemberId = members.get(work.reviewerRoleId);
    if (!memberId || !reviewerMemberId) throw new Error('TEAM_PLAN_INVALID');
    return { key: work.taskKind, dependencies: [], memberId, position,
      workKey: work.workKey, dependencyWorkKeys: work.dependencyWorkKeys, reviewerMemberId, assignment: work };
  });
}

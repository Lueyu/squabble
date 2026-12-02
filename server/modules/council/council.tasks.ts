import { researchDeliverySchema } from './council-model-schemas';
import { BadRequestException } from '@nestjs/common';
import type { CouncilMember } from '../../../shared/council.interface';
import type { ResearchDelivery, ResearchGoal, ResearchSkillPin, ResearchTaskKind, ResearchWorkflowConfig } from '../../../shared/research-workflow.interface';
import { normalizeTicker } from './council.rules';
import { canonicalResearchTicker } from '../research-tools/research-valuation';
import { normalizeThesisContent, validateThesisReferences } from '../research-memory/research-memory.theses';

export interface TaskPlan { key: ResearchTaskKind; dependencies: ResearchTaskKind[]; memberId: string; position: number;
  workKey?: string; dependencyWorkKeys?: string[]; reviewerMemberId?: string;
  assignment?: import('../../../shared/team-workspace.interface').TeamWorkItem }
export function validateWorkflowInput(input: { goal?: unknown; peers?: unknown; parallelism?: unknown; recallEnabled?: unknown; toolMode?: unknown }, ticker: string): ResearchWorkflowConfig | undefined {
  if (input.goal === undefined) return undefined; // Historical callers retain their serial dialogue.
  if (!['comprehensive', 'financials', 'peers', 'valuation'].includes(String(input.goal))) throw new BadRequestException('Invalid research goal');
  if (input.parallelism !== undefined && input.parallelism !== 1 && input.parallelism !== 2) throw new BadRequestException('Parallelism must be 1 or 2');
  if (input.recallEnabled !== undefined && typeof input.recallEnabled !== 'boolean') throw new BadRequestException('Invalid memory preference');
  if (input.toolMode !== undefined && input.toolMode !== 'auto' && input.toolMode !== 'prefetch') throw new BadRequestException('Invalid workflow tool mode');
  const raw = input.peers ?? [];
  if (!Array.isArray(raw) || raw.length > 3) throw new BadRequestException('Select at most three peers');
  let peers: string[];
  try { peers = raw.map(value => { const symbol = canonicalResearchTicker(normalizeTicker(value)); if (!symbol) throw new Error('Invalid peer'); return symbol; }); }
  catch { throw new BadRequestException('Invalid peer ticker'); }
  if (new Set(peers).size !== peers.length || peers.includes(canonicalResearchTicker(ticker) ?? ticker)) throw new BadRequestException('Peers must be distinct from the subject');
  if (input.goal === 'peers' && !peers.length) throw new BadRequestException('Choose at least one peer');
  const toolMode = input.toolMode === 'auto' || input.toolMode === 'prefetch' ? input.toolMode : undefined;
  return { goal: input.goal as ResearchGoal, peers, parallelism: input.parallelism === 1 ? 1 : 2, recallEnabled: input.recallEnabled !== false,
    ...(toolMode ? { toolMode } : {}) };
}

export function planResearchTasks(goal: ResearchGoal, members: CouncilMember[]): TaskPlan[] {
  const moderator = members.find(m => m.role === 'manager');
  const reviewers = members.filter(m => m.role !== 'manager');
  if (!moderator || !reviewers.length) throw new Error('Research requires a member and moderator');
  const financial = reviewers.find(m => m.researchFocus?.includes('financials')) ?? reviewers[0];
  const business = reviewers.find(m => m.id !== financial.id) ?? financial;
  const valuation = reviewers.find(m => m.researchFocus?.includes('valuation')) ?? financial;
  const challenger = reviewers.find(m => m.role === 'challenger') ?? business;
  const tasks: Omit<TaskPlan, 'position'>[] = [{ key: 'financials', dependencies: [], memberId: financial.id }];
  if (goal === 'comprehensive' || goal === 'peers') tasks.push({ key: 'business', dependencies: [], memberId: business.id });
  if (goal === 'comprehensive' || goal === 'valuation') tasks.push({ key: 'valuation', dependencies: tasks.map(t => t.key), memberId: valuation.id });
  tasks.push({ key: 'challenge', dependencies: tasks.some(t => t.key === 'valuation') ? ['valuation'] : tasks.map(t => t.key), memberId: challenger.id });
  tasks.push({ key: 'summary', dependencies: tasks.map(t => t.key), memberId: moderator.id });
  return tasks.map((t, position) => ({ ...t, position }));
}

export function dependentTaskKeys(tasks: Array<Pick<TaskPlan, 'key' | 'dependencies'>>, selected: ResearchTaskKind[]): ResearchTaskKind[] {
  const result = new Set(selected);
  for (const t of tasks) if (t.dependencies.some(d => result.has(d))) result.add(t.key);
  return tasks.filter(t => result.has(t.key)).map(t => t.key);
}

export function validateDelivery(raw: unknown, validIds: Set<string>, pins: ResearchSkillPin[]): ResearchDelivery {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('DELIVERY_INVALID');
  // Extension fields (execution plan / native sources) keep their existing validation owners.
  const parsed = researchDeliverySchema.strip().safeParse(raw);
  if (!parsed.success) {
    const field = parsed.error.issues[0]?.path[0];
    throw new Error(field === 'currency' ? 'DELIVERY_CURRENCY_INVALID'
      : field === 'response' ? 'DELIVERY_RESPONSE_INVALID'
        : field === 'thesisCandidates' ? 'DELIVERY_THESIS_INVALID' : 'DELIVERY_INVALID');
  }
  const value = parsed.data;
  if (value.evidenceIds.some(id => !validIds.has(id)) || (!value.evidenceIds.length && !value.gaps.length)) throw new Error('DELIVERY_CITATION_INVALID');
  if (value.skillVersions.length !== pins.length || pins.some(pin =>
    !value.skillVersions.some(skill => skill.id === pin.id && skill.version === pin.version && skill.hash === pin.hash))) throw new Error('DELIVERY_SKILL_VERSION_INVALID');
  if (!Number.isFinite(Date.parse(value.asOf))) throw new Error('DELIVERY_DATE_INVALID');
  const thesisCandidates = value.thesisCandidates?.map(candidate => {
    if (!validateThesisReferences(candidate, validIds)) throw new Error('DELIVERY_CITATION_INVALID');
    return { ...normalizeThesisContent(candidate, 'agent'), ...(candidate.expiresAt !== undefined ? { expiresAt: candidate.expiresAt } : {}) };
  });
  return { ...value, currency: value.currency, skillVersions: pins.map(({ id, version, hash }) => ({ id, version, hash })),
    ...(thesisCandidates ? { thesisCandidates } : {}) };
}

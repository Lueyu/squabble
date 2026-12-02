/**
 * Bounded dynamic DAG planner for Council Research Workflows.
 *
 * Allows a model planner to tailor task composition and acyclic dependencies within strict
 * structural invariants (<= 5 tasks including a single terminal `summary` owned by the
 * `manager` seat, valid `ResearchTaskKind`s, valid member assignments, zero cycles), with
 * 1-shot diagnostic repair and deterministic fallback to `planResearchTasks`.
 */
import { z } from 'zod';
import type { ChatMessage } from '../research-core/llm.service';
import type { CouncilMember } from '../../../shared/council.interface';
import type { ResearchGoal, ResearchTaskKind } from '../../../shared/research-workflow.interface';
import { planResearchTasks, type TaskPlan } from './council.tasks';

const TASK_KINDS = ['financials', 'business', 'valuation', 'challenge', 'summary'] as const;

const candidateTaskSchema = z.object({
  key: z.enum(TASK_KINDS),
  dependencies: z.array(z.enum(TASK_KINDS)).max(4),
  memberId: z.string().trim().min(1).max(100),
}).strict();

const candidatePlanSchema = z.object({
  tasks: z.array(candidateTaskSchema).min(2).max(5),
}).strict();

export interface CouncilPlannerDiagnostic {
  code:
    | 'SCHEMA_INVALID'
    | 'MODERATOR_REQUIRED'
    | 'DUPLICATE_TASK_KEY'
    | 'SUMMARY_REQUIRED'
    | 'SUMMARY_MODERATOR_REQUIRED'
    | 'SUMMARY_NOT_TERMINAL'
    | 'NON_MANAGER_WORK_REQUIRED'
    | 'UNKNOWN_MEMBER'
    | 'MANAGER_ON_RESEARCH_NODE'
    | 'SELF_DEPENDENCY'
    | 'UNKNOWN_DEPENDENCY'
    | 'TASK_CYCLE';
  message: string;
  taskKey?: ResearchTaskKind;
}

export interface CouncilPlanValidationResult {
  ok: boolean;
  tasks?: TaskPlan[];
  diagnostics?: CouncilPlannerDiagnostic[];
}

export interface CouncilPlanProposal {
  source: 'llm' | 'llm_repaired' | 'deterministic_fallback';
  tasks: TaskPlan[];
  repairDiagnostics: CouncilPlannerDiagnostic[];
  fallbackReason: string | null;
}

export function validateCouncilTaskPlan(
  rawCandidate: unknown,
  members: readonly CouncilMember[],
): CouncilPlanValidationResult {
  const moderator = members.find(member => member.role === 'manager');
  const specialists = members.filter(member => member.role !== 'manager');
  if (!moderator || !specialists.length) {
    return {
      ok: false,
      diagnostics: [{ code: 'MODERATOR_REQUIRED', message: 'Council workflow requires a manager moderator and at least one specialist.' }],
    };
  }

  const parsed = candidatePlanSchema.safeParse(rawCandidate);
  if (!parsed.success) {
    return {
      ok: false,
      diagnostics: parsed.error.issues.slice(0, 6).map(issue => ({
        code: 'SCHEMA_INVALID' as const,
        message: `${issue.path.join('.') || 'tasks'}: ${issue.message}`,
      })),
    };
  }

  const diagnostics: CouncilPlannerDiagnostic[] = [];
  const memberById = new Map(members.map(member => [member.id, member]));
  const seenKeys = new Set<ResearchTaskKind>();

  for (const item of parsed.data.tasks) {
    if (seenKeys.has(item.key)) {
      diagnostics.push({ code: 'DUPLICATE_TASK_KEY', message: `Duplicate task key "${item.key}".`, taskKey: item.key });
    }
    seenKeys.add(item.key);
    const assigned = memberById.get(item.memberId);
    if (!assigned) {
      diagnostics.push({ code: 'UNKNOWN_MEMBER', message: `Unknown memberId "${item.memberId}".`, taskKey: item.key });
    } else if (item.key !== 'summary' && assigned.role === 'manager') {
      diagnostics.push({ code: 'MANAGER_ON_RESEARCH_NODE', message: 'Manager owns only the terminal summary node.', taskKey: item.key });
    }
  }

  const summary = parsed.data.tasks.find(item => item.key === 'summary');
  if (!summary) {
    diagnostics.push({ code: 'SUMMARY_REQUIRED', message: 'Plan must include a terminal "summary" task.' });
  } else if (summary.memberId !== moderator.id) {
    diagnostics.push({ code: 'SUMMARY_MODERATOR_REQUIRED', message: `Summary must be assigned to manager "${moderator.id}".`, taskKey: 'summary' });
  }

  const nonSummaryKeys = parsed.data.tasks.filter(item => item.key !== 'summary').map(item => item.key);
  if (!nonSummaryKeys.length) {
    diagnostics.push({ code: 'NON_MANAGER_WORK_REQUIRED', message: 'Plan must include at least one non-summary research node.' });
  }

  for (const item of parsed.data.tasks) {
    for (const dep of item.dependencies) {
      if (dep === item.key) {
        diagnostics.push({ code: 'SELF_DEPENDENCY', message: `Task "${item.key}" cannot depend on itself.`, taskKey: item.key });
      } else if (!seenKeys.has(dep)) {
        diagnostics.push({ code: 'UNKNOWN_DEPENDENCY', message: `Task "${item.key}" depends on missing task "${dep}".`, taskKey: item.key });
      } else if (dep === 'summary') {
        diagnostics.push({ code: 'SUMMARY_NOT_TERMINAL', message: `Task "${item.key}" cannot depend on terminal "summary".`, taskKey: item.key });
      }
    }
  }

  if (summary) {
    const summaryDeps = new Set(summary.dependencies);
    if (nonSummaryKeys.some(key => !summaryDeps.has(key))) {
      diagnostics.push({
        code: 'SUMMARY_NOT_TERMINAL',
        message: 'Summary dependencies must cover every non-summary research task so no branch is orphaned.',
        taskKey: 'summary',
      });
    }
  }

  const byKey = new Map<ResearchTaskKind, (typeof parsed.data.tasks)[number]>(
    parsed.data.tasks.map(item => [item.key, item]),
  );
  const visitState = new Map<ResearchTaskKind, 0 | 1 | 2>();
  const hasCycle = (key: ResearchTaskKind): boolean => {
    const state = visitState.get(key) ?? 0;
    if (state === 1) return true;
    if (state === 2) return false;
    visitState.set(key, 1);
    const cyclic = (byKey.get(key)?.dependencies ?? []).some(dep => seenKeys.has(dep) && hasCycle(dep));
    visitState.set(key, 2);
    return cyclic;
  };
  for (const item of parsed.data.tasks) {
    if (hasCycle(item.key)) {
      diagnostics.push({ code: 'TASK_CYCLE', message: `Cyclic dependency detected involving "${item.key}".`, taskKey: item.key });
    }
  }

  if (diagnostics.length > 0) {
    return { ok: false, diagnostics };
  }

  // Deterministic topological ordering independent of LLM array emission order.
  const remaining = new Map(parsed.data.tasks.map(item => [
    item.key,
    { key: item.key, memberId: item.memberId, dependencies: [...new Set(item.dependencies)] },
  ]));
  const ready = [...remaining.keys()].filter(key => remaining.get(key)!.dependencies.length === 0).sort();
  const ordered: TaskPlan[] = [];
  while (ready.length > 0) {
    const nextKey = ready.shift()!;
    const current = remaining.get(nextKey)!;
    remaining.delete(nextKey);
    ordered.push({ ...current, position: ordered.length });
    for (const candidateKey of [...remaining.keys()]) {
      if (remaining.get(candidateKey)!.dependencies.every(dep => !remaining.has(dep)) && !ready.includes(candidateKey)) {
        ready.push(candidateKey);
        ready.sort();
      }
    }
  }

  return { ok: true, tasks: ordered };
}

export async function proposeCouncilTaskPlan(input: {
  goal: ResearchGoal;
  ticker: string;
  peers?: readonly string[];
  members: CouncilMember[];
  generateJson: (messages: ChatMessage[], purpose: 'council-dag-planner' | 'council-dag-planner-repair') => Promise<unknown>;
  allowFallback?: boolean;
}): Promise<CouncilPlanProposal> {
  const initialMessages: ChatMessage[] = [
    {
      role: 'system',
      content: [
        'Propose a bounded Council research DAG JSON `{ "tasks": [{ "key", "dependencies", "memberId" }] }`.',
        'Invariants: 2..5 unique tasks from ["financials","business","valuation","challenge","summary"];',
        'manager seat owns ONLY terminal "summary" which must depend on all non-summary tasks; strict DAG without cycles.',
      ].join(' '),
    },
    {
      role: 'user',
      content: JSON.stringify({
        goal: input.goal,
        ticker: input.ticker,
        peers: input.peers ?? [],
        members: input.members.map(member => ({
          id: member.id,
          role: member.role,
          researchFocus: member.researchFocus ?? [],
        })),
      }),
    },
  ];

  let repairDiagnostics: CouncilPlannerDiagnostic[] = [];
  let fallbackReason: string | null = null;

  try {
    const firstRaw = await input.generateJson(initialMessages, 'council-dag-planner');
    const firstEval = validateCouncilTaskPlan(firstRaw, input.members);
    if (firstEval.ok && firstEval.tasks) {
      return { source: 'llm', tasks: firstEval.tasks, repairDiagnostics: [], fallbackReason: null };
    }

    const firstDiagnostics = firstEval.diagnostics ?? [];
    repairDiagnostics = firstDiagnostics;
    const repairMessages: ChatMessage[] = [
      ...initialMessages,
      { role: 'assistant', content: JSON.stringify(firstRaw ?? null).slice(0, 3000) },
      {
        role: 'user',
        content: JSON.stringify({
          instruction: 'Repair all DAG validation diagnostics and return ONLY `{ "tasks": [...] }` JSON.',
          diagnostics: firstDiagnostics,
        }),
      },
    ];
    const secondRaw = await input.generateJson(repairMessages, 'council-dag-planner-repair');
    const secondEval = validateCouncilTaskPlan(secondRaw, input.members);
    if (secondEval.ok && secondEval.tasks) {
      return { source: 'llm_repaired', tasks: secondEval.tasks, repairDiagnostics, fallbackReason: null };
    }

    const secondDiagnostics = secondEval.diagnostics ?? [];
    repairDiagnostics = secondDiagnostics;
    fallbackReason = `COMPILER_REJECTED:${secondDiagnostics[0]?.code ?? 'PLAN_INVALID'}`;
  } catch (error) {
    fallbackReason = `MODEL_UNAVAILABLE:${error instanceof Error ? error.message.slice(0, 120) : 'UNKNOWN'}`;
  }

  if (input.allowFallback === false) {
    throw new Error(fallbackReason ?? 'COUNCIL_PLAN_INVALID');
  }

  return {
    source: 'deterministic_fallback',
    tasks: planResearchTasks(input.goal, input.members),
    repairDiagnostics,
    fallbackReason,
  };
}

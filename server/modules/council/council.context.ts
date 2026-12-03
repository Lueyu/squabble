import { summarizeCouncilHistory, type HistoryMessage } from './council-history';
import { jsonChatMessages } from '../research-core/llm.service';
import type { BuilderConfig } from '@shared/api.interface';
import type { CouncilCandidate, CouncilMember, CouncilMessage } from '@shared/council.interface';
import { stablePromptInput } from '../llm-budget/prompt-prefix';
import { estimateInputTokens, modelInputBudget, DEFAULT_LLM_BUDGET } from '../llm-budget/llm-budget.rules';
import { byteExcerpt, criticalEvidenceGaps, evidenceExcerpts, frozenOwnerEvidence, isRuleCandidate, type CouncilEvidence } from './council.rules';
import type { DialogueTurn } from './council.types';
import { conversationExcerpt } from './council.dialogue';
import type { threadPromptContext } from './council.thread';

interface ContextMessage {
  id: string; memberName: string; role: string; content: string;
  metadata?: Pick<CouncilMessage, 'questions' | 'reasoningSummary' | 'evidenceIds'> | null;
}
interface ContextInput {
  historyMessages?: HistoryMessage[];
  inputTokenLimit?: number; countInputTokens?: typeof estimateInputTokens;
  model?: string; inputLimit?: number; publicClaims?: CouncilMessage['claims'];
  thread?: ReturnType<typeof threadPromptContext>;
  ticker: string; candidate: CouncilCandidate | null; config: BuilderConfig; member: CouncilMember;
  turn: DialogueTurn; evidence: CouncilEvidence[]; userMessages: string[]; userMessageIds?: string[];
  currentDiscussion: ContextMessage[]; previousDiscussion: ContextMessage[]; systemPrompt: string;
}

/** Latest user text is never silently truncated; older context is explicitly excerpted. */
export function packDiscussionContext(input: ContextInput) {
  const inputLimit = input.inputLimit ?? input.inputTokenLimit ?? modelInputBudget(input.model ?? '', DEFAULT_LLM_BUDGET);
  const count = input.countInputTokens ?? estimateInputTokens;
  const requestTokens = (data: object) => count(jsonChatMessages([
    { role: 'system', content: input.systemPrompt },
    { role: 'user', content: JSON.stringify(stablePromptInput(data)) },
  ]), input.model);
  const frozenIds = new Set(frozenOwnerEvidence(input.evidence).map(item => item.id));
  const typedFinancialIds = new Set(input.evidence.filter(item =>
    item.metadata?.sources.some(source => source.kind === 'financial' && source.facts.length),
  ).map(item => item.id));
  const currentIds = new Set(input.currentDiscussion.map(message => message.id));
  const previousIds = new Set(input.previousDiscussion.map(message => message.id));
  const exchange = conversationExcerpt(input.currentDiscussion, 550);
  const excerpts = new Map(exchange.map(reply => [reply.id, reply]));
  const profiles = [
    { evidence: 2100, history: 3, custom: 360, personality: 120, gaps: 160 },
    { evidence: 1700, history: 2, custom: 220, personality: 90, gaps: 140 },
    { evidence: 1300, history: 1, custom: 140, personality: 60, gaps: 120 },
    { evidence: 1100, history: 0, custom: 80, personality: 50, gaps: 100 },
    { evidence: 900, history: 0, custom: 60, personality: 0, gaps: 80 },
    { evidence: 900, history: 0, custom: 0, personality: 0, gaps: 60, evidenceText: 160 },
  ];
  const make = (limits: typeof profiles[number]) => {
    const evidence = evidenceExcerpts(input.evidence, limits.evidence).map(item => ({ ...item,
      content: limits.evidenceText && item.metadata && !frozenIds.has(item.id) && !('agentMemory' in item)
        ? byteExcerpt(item.content, typedFinancialIds.has(item.id) ? 0 : limits.evidenceText) : item.content }));
    const included = new Set(evidence.map(item => item.id));
    const base = {
    ...(input.thread ? { thread: input.thread } : {}),
    ...(input.publicClaims ? { publicClaims: input.publicClaims } : {}),
    ticker: input.ticker, candidate: input.candidate, phase: input.turn.phase,
    ruleOnly: isRuleCandidate(input.config, input.candidate),
    criticalEvidenceMissing: criticalEvidenceGaps(input.evidence.filter(item => included.has(item.id) || item.sourceName === 'Data Unavailable')),
    member: { name: input.member.name, role: input.member.roleTitle ?? input.member.role,
      personality: byteExcerpt(input.member.personality ?? '', limits.personality), focus: input.member.researchFocus,
      style: input.member.speakingStyle, instructions: input.member.rosterAgentId ? input.member.instructions : byteExcerpt(input.member.instructions, limits.custom) },
    ...(limits.custom && input.config.customPrompt ? { investorInstructions: byteExcerpt(input.config.customPrompt, limits.custom) } : {}),
    steering: input.userMessages.slice(-1),
    conversation: exchange,
    availableResearch: ['financials', 'valuation', 'news', 'price', ...(input.config.council?.webResearch ? ['web'] : [])],
    evidenceExcerpts: true, evidence,
    gaps: input.evidence.filter((item) => item.sourceName === 'Data Unavailable').slice(0, 3)
      .map((item) => ({ title: byteExcerpt(item.title, 50), detail: byteExcerpt(item.content, limits.gaps) })),
    };
    const history = summarizeCouncilHistory(input.historyMessages ?? [
      ...input.userMessages.map((content, index) => ({ id: input.userMessageIds?.[index] ?? `user:${index}`, role: 'user', content,
        ...(index === input.userMessages.length - 1 ? { contentLocation: 'steering' as const } : {}) })),
      ...input.previousDiscussion.map(message => ({ ...message, evidenceIds: message.metadata?.evidenceIds })),
      ...input.currentDiscussion.map(message => ({ ...message, evidenceIds: message.metadata?.evidenceIds })),
    ], [input.config.customPrompt], {
      maxTokens: Math.max(0, inputLimit - requestTokens(base)),
      countTokens: text => count([{ role: 'user', content: text }], input.model),
    }, limits.history);

    const previousDiscussion = history.recent.filter(message => previousIds.has(message.id));
    const recent = new Map(history.recent.map(message => [message.id, message]));
    const conversation = input.currentDiscussion.flatMap(message => {
      const excerpt = excerpts.get(message.id);
      const full = recent.get(message.id);
      if (!excerpt && !full) return [];
      return [{ ...excerpt, id: message.id, content: full?.content ?? excerpt.content }];
    });
    const visible = new Set(conversation.map(message => message.id));
    history.rollingSummary = history.rollingSummary.filter(message => !visible.has(message.messageId));
    history.recent = history.recent.filter(message => !previousIds.has(message.id) && !currentIds.has(message.id));
    return { ...base, previousDiscussion, history, conversation };
  };
  let data = make(profiles[0]);
  for (const profile of profiles.slice(1)) {
    if (requestTokens(data) <= inputLimit) break;
    data = make(profile);
  }
  // Return protected overflow intact so the central pre-transport gate rejects it.
  return stablePromptInput(data);
}

/** Deterministic extractive summaries: no provider call, rewritten number, or invented citation. */
export interface HistoryMessage {
  id: string; role: string; content: string; evidenceIds?: string[]; contentLocation?: 'steering';
}
export interface HistoryTokenBudget { maxTokens: number; countTokens(text: string): number }
interface PinnedFact {
  messageId: string; sourceRole: string; content: string; evidenceIds: string[];
  kind: 'constraint' | 'target' | 'assumption' | 'numerical-conclusion';
  status: 'active' | 'superseded' | 'proposed'; supersedes?: string[];
}
// A decimal point or ticker dot is never a boundary. Excerpts are always original substrings.
const sentences = (content: string) => [...new Set(content.split(/(?<=[。！？!?\n])|(?<=\.)\s+(?=[A-Z])/u)
  .map(value => value.trim()).filter(Boolean))];
const constraint = /不得|禁止|禁买|不买|不允许|不能|不超过|不高于|上限|下限|至少|至多|必须|只能|约束|\b(?:must|never|do not|don't|avoid|maximum|minimum|limit|cap)\b/iu;
const target = /目标|标的|仅研究|\b(?:target|focus on|ticker|symbol)\b/iu;
const assumption = /已确认假设|确认的假设|假设为|\b(?:confirmed assumption|assume that)\b/iu;
const unit = /[$￥¥€£]|%|万元|亿元|元|股|倍|\b(?:USD|HKD|CNY|RMB|million|billion|shares|percent)\b/iu;
const conclusion = /结论|确认|为|是|营收|利润|估值|价格|占比|\b(?:confirmed|conclude|reported|revenue|profit|price|amount|equals|is|was)\b/iu;
const revision = /改为|调整为|更新为|取代|不再|取消|改成|\b(?:change|replace|update|instead|now|revised)\b/iu;
function factKind(content: string): PinnedFact['kind'] | null {
  if (constraint.test(content)) return 'constraint';
  if (target.test(content)) return 'target';
  if (assumption.test(content)) return 'assumption';
  return /\d/u.test(content) && unit.test(content) && conclusion.test(content) && !/[?？]/u.test(content)
    ? 'numerical-conclusion' : null;
}
function factSubject(content: string): string | null {
  const account = content.match(/(?:\baccount(?: id)?|账户)\s*[:：=]\s*([\w-]+)/iu)?.[1] ?? null;
  if (/\baccount\b|账户/iu.test(content) && !account) return null;
  if (/目标标的|target ticker|target symbol/iu.test(content)) return `target-ticker:${account ?? 'all'}`;
  if (!/(仓位|持仓|position|allocation)/iu.test(content) || !/(上限|不超过|不高于|limit|maximum|cap)/iu.test(content)) return null;
  const words = new Set(['USD', 'HKD', 'CNY', 'RMB', 'MAX', 'MIN', 'MAXIMUM', 'MINIMUM', 'POSITION', 'ALLOCATION', 'LIMIT', 'CAP', 'NOW', 'CHANGE', 'THE', 'TO', 'IS']);
  const tickers = [...content.matchAll(/\b[A-Z][A-Z0-9]*(?:[.-][A-Z0-9]+)*\b/gu)].map(match => match[0]).filter(word => !words.has(word));
  const mainland = [...content.matchAll(/\b\d{6}(?:\.(?:SH|SZ|BJ))?\b/gu)].map(match => match[0]);
  const symbols = [...new Set([...tickers, ...mainland])].sort();
  if (!symbols.length) {
    const globalChinese = /^(?:请|将|请将|把|现在|更新|调整|修改|已确认|确认|设定|设置|组合|整体|总)?(?:仓位|持仓)(?:上限|比例上限|限制|不超过)(?:为|是|从|改为|调整为|更新为|改成|不超过|设为|设置为|至|到|和|、|\s|[0-9.,%％。！!：:])+$/u.test(content);
    const grammar = new Set(['maximum', 'minimum', 'position', 'positions', 'allocation', 'is', 'was', 'now', 'change', 'the',
      'to', 'limit', 'cap', 'portfolio', 'all', 'for', 'my', 'our', 'from', 'revised', 'update', 'set', 'at', 'a', 'an', 'of', 'percent', 'percentage']);
    const english: string[] = content.match(/[A-Za-z][A-Za-z-]*/gu) ?? [];
    const globalEnglish = !/\p{Script=Han}/u.test(content) && english.length > 0 && english.every(word => grammar.has(word.toLowerCase()));
    // A lowercase ticker or an unrecognized named Chinese scope is not evidence of a portfolio-wide limit.
    if (!globalChinese && !globalEnglish) return null;
  }
  return `position-cap:${symbols.join(',') || 'portfolio'}:${account ?? 'all'}`;
}

export function summarizeCouncilHistory(messages: HistoryMessage[], pinnedFacts: string[], budget: HistoryTokenBudget, recentCount = 3) {
  if (!Number.isFinite(budget.maxTokens) || budget.maxTokens < 0) throw new Error('COUNCIL_CONTEXT_BUDGET_INVALID');
  const pins: PinnedFact[] = [...new Set(pinnedFacts.flatMap(sentences))].map(content => ({
    messageId: 'investor-instructions', sourceRole: 'user', content, evidenceIds: [], kind: 'constraint', status: 'active',
  }));
  for (const message of messages) {
    for (const content of sentences(message.content)) {
      const kind = factKind(content);
      if (!kind) continue;
      const subject = factSubject(content);
      const prior = message.role === 'user' && revision.test(content) && subject ? pins.filter(pin => pin.sourceRole === 'user' && pin.status === 'active'
        && pin.messageId !== message.id && factSubject(pin.content) === subject) : [];
      for (const pin of prior) pin.status = 'superseded';
      pins.push({ messageId: message.id, sourceRole: message.role, content, kind,
        status: message.role !== 'user' && kind !== 'numerical-conclusion' ? 'proposed' : 'active', evidenceIds: [...new Set(message.evidenceIds ?? [])],
        ...(prior.length ? { supersedes: [...new Set(prior.map(pin => pin.messageId))] } : {}) });
    }
  }
  const references = messages.map(message => ({ messageId: message.id, evidenceIds: [...new Set(message.evidenceIds ?? [])],
    ...(message.contentLocation ? { contentLocation: message.contentLocation } : {}) }));
  const result = {
    mode: 'deterministic-extractive-v2', pinnedFacts: pins, references,
    recent: [] as HistoryMessage[], rollingSummary: [] as Array<{ messageId: string; content: string }>,
    protectedOverflow: false,
  };
  const tokens = () => budget.countTokens(JSON.stringify(result));
  // Protected overflow reaches the central pre-transport gate intact; never silently remove pins/IDs.
  if (tokens() > budget.maxTokens) { result.protectedOverflow = true; return result; }
  let count = Math.min(Math.max(0, recentCount), messages.length);
  for (; count > 0; count--) {
    result.recent = messages.slice(-count).map(message => message.contentLocation ? { ...message, content: '' } : message);
    if (tokens() <= budget.maxTokens) break;
  }
  if (!count) result.recent = [];
  const older = count ? messages.slice(0, -count) : messages;
  for (const message of older) {
    if (message.contentLocation) continue;
    const content = sentences(message.content)[0] ?? '';
    if (!content) continue;
    result.rollingSummary.push({ messageId: message.id, content });
    if (tokens() > budget.maxTokens) result.rollingSummary.pop();
  }
  return result;
}

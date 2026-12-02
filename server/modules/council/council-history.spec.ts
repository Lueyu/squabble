import assert from 'node:assert/strict';
import { test } from 'node:test';
import { summarizeCouncilHistory } from './council-history';
const budget = { maxTokens: 12000, countTokens: (text: string) => Buffer.byteLength(text) };

test('long history retains constraints, original numbers and every citation/message identity', () => {
  const messages = Array.from({ length: 40 }, (_, index) => ({ id: `message-${index}`, role: 'user',
    content: index === 0 ? '仓位上限为17%。禁止购买未盈利公司。' : 'Review the supplied filing. Additional ordinary background.',
    evidenceIds: [`filing-${index}`] }));
  const result = summarizeCouncilHistory(messages, ['Never buy on margin.'], budget);
  assert.equal(result.references.length, 40);
  assert.deepEqual(result.references.flatMap(item => item.evidenceIds), messages.flatMap(item => item.evidenceIds));
  assert.ok(result.pinnedFacts.some(item => item.messageId === 'message-0' && item.content === '仓位上限为17%。'));
  assert.ok(result.pinnedFacts.some(item => item.content === '禁止购买未盈利公司。'));
  assert.ok(result.pinnedFacts.some(item => item.content === 'Never buy on margin.'));
  assert.deepEqual(result.recent, messages.slice(-3));
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 12000);
  for (const item of result.rollingSummary) assert.ok(messages.find(message => message.id === item.messageId)?.content.includes(item.content));
  assert.deepEqual(result, summarizeCouncilHistory(messages, ['Never buy on margin.'], budget));
});

test('protected overflow is explicit and preserves the exact constraint for the central budget gate', () => {
  const content = 'must retain ' + 'x'.repeat(13000);
  const result = summarizeCouncilHistory([{ id: 'user:0', role: 'user', content }], [], budget);
  assert.equal(result.protectedOverflow, true);
  assert.equal(result.pinnedFacts[0].content, content);
  assert.equal(result.references[0].messageId, 'user:0');
});

test('decimal money, percentages, units, ticker dots and evidence IDs stay in original excerpts', () => {
  const content = '目标标的 BRK.B；仓位上限为5.5%，买入价格不得超过$23.75。Confirmed value is USD 1,234.56 million.';
  const result = summarizeCouncilHistory([{ id: 'original', role: 'user', content, evidenceIds: ['filing:v7'] }], [], budget);
  assert.equal(result.pinnedFacts.length, 2);
  assert.ok(result.pinnedFacts.some(fact => fact.content.includes('BRK.B') && fact.content.includes('5.5%') && fact.content.includes('$23.75')));
  assert.ok(result.pinnedFacts.some(fact => fact.content === 'Confirmed value is USD 1,234.56 million.'));
  assert.deepEqual(result.references[0].evidenceIds, ['filing:v7']);
  assert.ok(result.pinnedFacts.every(fact => content.includes(fact.content)));
});

test('long ordinary user steering is summarizable under a caller-supplied token budget', () => {
  const messages = Array.from({ length: 150 }, (_, index) => ({ id: `user-${index}`, role: 'user',
    content: 'Please review the supplied filing. '.repeat(100), evidenceIds: [] }));
  const tokens = (text: string) => Math.ceil(Buffer.byteLength(text) / 4);
  const result = summarizeCouncilHistory(messages, [], { maxTokens: 4500, countTokens: tokens });
  assert.equal(result.protectedOverflow, false);
  assert.equal(result.pinnedFacts.length, 0);
  assert.equal(result.references.length, messages.length);
  assert.ok(result.recent.length > 0);
  assert.ok(result.recent.every(message => message.content === messages[0].content));
  assert.ok(result.rollingSummary.length > 0);
  assert.ok(tokens(JSON.stringify(result)) <= 4500);
  assert.ok(Buffer.byteLength(JSON.stringify(result)) > 12000, 'there is no fixed byte capacity');
  assert.ok(JSON.stringify(result).length < JSON.stringify(messages).length / 10);
});

test('an explicit newer position limit supersedes the older limit with both source excerpts retained', () => {
  const result = summarizeCouncilHistory([
    { id: 'old', role: 'user', content: '仓位上限为5.5%。', evidenceIds: ['decision:old'] },
    { id: 'ordinary', role: 'user', content: '请继续看下财报里的业务说明。' },
    { id: 'new', role: 'user', content: '将仓位上限改为3.25%。', evidenceIds: ['decision:new'] },
  ], [], budget);
  assert.equal(result.pinnedFacts[0].status, 'superseded');
  assert.equal(result.pinnedFacts[0].content, '仓位上限为5.5%。');
  assert.equal(result.pinnedFacts[1].status, 'active');
  assert.equal(result.pinnedFacts[1].content, '将仓位上限改为3.25%。');
  assert.deepEqual(result.pinnedFacts[1].supersedes, ['old']);
  assert.deepEqual(result.pinnedFacts[1].evidenceIds, ['decision:new']);
});

test('assistant proposals cannot supersede user constraints and unrelated ticker/account caps remain independent', () => {
  const result = summarizeCouncilHistory([
    { id: 'aapl', role: 'user', content: 'Maximum AAPL position allocation is 5%.' },
    { id: 'assistant', role: 'researcher', content: 'Now change the maximum AAPL position allocation to 20%.' },
    { id: 'msft', role: 'user', content: 'Now change maximum MSFT position allocation to 3%.' },
    { id: 'account-a', role: 'user', content: 'Maximum AAPL position allocation for account: alpha is 4%.' },
    { id: 'account-b', role: 'user', content: 'Now change maximum AAPL position allocation for account: beta to 2%.' },
  ], [], budget);
  assert.equal(result.pinnedFacts.find(fact => fact.messageId === 'aapl')?.status, 'active');
  assert.equal(result.pinnedFacts.find(fact => fact.messageId === 'assistant')?.status, 'proposed');
  assert.equal(result.pinnedFacts.find(fact => fact.messageId === 'msft')?.supersedes, undefined);
  assert.equal(result.pinnedFacts.find(fact => fact.messageId === 'account-a')?.status, 'active');
  assert.equal(result.pinnedFacts.find(fact => fact.messageId === 'account-b')?.supersedes, undefined);
});

test('ambiguous lowercase or named Chinese instrument scopes never collide as portfolio-wide limits', () => {
  for (const pair of [
    ['Maximum aapl position allocation is 5%.', 'Now change maximum msft position allocation to 3%.'],
    ['苹果仓位上限为5%。', '将微软仓位上限改为3%。'],
    ['Maximum 苹果 position allocation is 5%.', 'Now change maximum 微软 position allocation to 3%.'],
    ['仓位上限苹果5%。', '将仓位上限改为微软3%。'],
  ]) {
    const result = summarizeCouncilHistory([
      { id: 'first', role: 'user', content: pair[0] }, { id: 'second', role: 'user', content: pair[1] },
    ], [], budget);
    assert.equal(result.pinnedFacts[0].status, 'active');
    assert.equal(result.pinnedFacts[1].status, 'active');
    assert.equal(result.pinnedFacts[1].supersedes, undefined);
  }
});

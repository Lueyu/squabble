import assert from 'node:assert/strict';
import { test } from 'node:test';
import { teamCouncilMembers, teamTaskPlan, dependentTeamWorkKeys, parseSavedTeamResponse } from './council.team';

test('saved billed rejection cannot become a successful JSON delivery on recovery', () => {
  for (const responseErrorCode of ['LLM_OUTPUT_REJECTED', 'LLM_FINISH_REASON_UNKNOWN', 'LLM_OUTPUT_LIMIT']) {
    assert.throws(() => parseSavedTeamResponse({ text: '{"ok":true}', responseErrorCode }), { message: responseErrorCode });
    assert.throws(() => parseSavedTeamResponse({ data: { ok: true }, responseErrorCode }), { message: responseErrorCode });
  }
});
import { validateDelivery } from './council.tasks';
import type { TeamExecutionContext } from '../../../shared/team-workspace.interface';

const context = { plan: { leadRoleId: 'lead', work: [
  { workKey: 'a', roleId: 'expert', taskKind: 'specialist', dependencyWorkKeys: [], reviewerRoleId: 'lead', objective: '2025 cash flow', expectedOutput: 'sources' },
  { workKey: 'b', roleId: 'expert', taskKind: 'specialist', dependencyWorkKeys: [], reviewerRoleId: 'lead', objective: '2026 cash flow', expectedOutput: 'sources' },
  { workKey: 'summary', roleId: 'lead', taskKind: 'summary', dependencyWorkKeys: ['a', 'b'], reviewerRoleId: 'lead', objective: 'synthesis', expectedOutput: 'decision' },
] }, members: [
  { roleId: 'lead', memberId: 'leader', label: 'Lead', responsibility: 'synthesize', expectedOutput: 'decision', executor: { executionMode: 'model', connectionId: 'explicit', model: 'fixture' } },
  { roleId: 'expert', memberId: 'expert', label: 'Expert', responsibility: 'verify', expectedOutput: 'sources', executor: { executionMode: 'model', connectionId: 'explicit-2', model: 'fixture' } },
] } as unknown as TeamExecutionContext;
test('frozen plan preserves distinct work identities and explicit reviewer', () => {
  const plan = teamTaskPlan(context);
  assert.equal(plan.length, 3);
  assert.deepEqual(plan.map(p => p.workKey), ['a', 'b', 'summary']);
  assert.deepEqual(plan[2].dependencyWorkKeys, ['a', 'b']);
  assert.equal(plan[0].reviewerMemberId, 'leader');
});
test('role and execution connection remain independent, with exactly one manager', () => {
  const members = teamCouncilMembers(context);
  assert.equal(members.filter(m => m.role === 'manager').length, 1);
  assert.equal(members[1].connectionId, 'explicit-2');
  assert.ok(members[1].instructions?.includes('verify'));
  const solo = structuredClone(context); solo.members = [context.members[0]];
  assert.equal(teamCouncilMembers(solo).length, 1);
});
test('retry invalidates every downstream summary while retaining unrelated branches', () => {
  const tasks = [
    { workKey: 'a', dependencyWorkKeys: [] }, { workKey: 'b', dependencyWorkKeys: [] },
    { workKey: 'c', dependencyWorkKeys: ['a'] }, { workKey: 'summary', dependencyWorkKeys: ['b', 'c'] },
  ];
  assert.deepEqual([...dependentTeamWorkKeys(tasks, 'a')].sort(), ['a', 'c', 'summary']);
});
test('saved-response parsing preserves JSON and never puts private malformed text in errors', () => {
  assert.deepEqual(parseSavedTeamResponse({ text: '```json\n{"ok":true}\n```' }), { ok: true });
  assert.throws(() => parseSavedTeamResponse({ text: 'private model text' }), { message: 'LLM_INVALID_JSON' });
});

test('strict wire receipts reparse with the original schema and null mode without another model call', () => {
  const content = { conclusion: 'Gap', evidenceIds: [], asOf: '2026-12-03', currency: null, units: 'ratio',
    assumptions: [], gaps: ['Missing source'], skillVersions: [], researchStance: null, thesisCandidates: null,
    response: { thesis: 'Gap', evidencePoints: [], risks: [], nextChecks: [], details: null } };
  const saved = { text: JSON.stringify(content), schemaName: 'research_delivery', strictJsonSchema: true };
  const value = parseSavedTeamResponse(saved);
  const delivery = validateDelivery(value, new Set(), []);
  assert.equal(delivery.response.details, undefined);
  assert.equal(delivery.currency, null);
  assert.throws(() => parseSavedTeamResponse({ ...saved, strictJsonSchema: false }), /LLM_INVALID_JSON/);
  assert.throws(() => parseSavedTeamResponse({ ...saved, schemaName: 'unknown' }), /LLM_INVALID_JSON/);
});

test('team execution retains exact friend identity and personality alongside role responsibility', () => {
  const saved = structuredClone(context);
  Object.assign(saved.members[0], { rosterAgentId: 'friend', rosterAgentVersionId: 'version', agentInstructions: 'PINNED_PERSONALITY', avatar: 'news', agentName: 'Actual friend' });
  const member = teamCouncilMembers(saved)[0];
  assert.equal(member.rosterAgentId, 'friend');
  assert.equal(member.rosterAgentVersionId, 'version');
  assert.match(member.instructions, /PINNED_PERSONALITY/u);
  assert.match(member.instructions, /synthesize/u);
  assert.equal(member.avatar, 'news');
  assert.equal(member.name, 'Actual friend');
  assert.equal(member.roleTitle, 'Lead');
  saved.plan.leadRoleId = 'expert';
  assert.equal(teamCouncilMembers(saved)[0].avatar, 'news', 'changing the execution role cannot change appearance');
  assert.equal(teamCouncilMembers(context)[0].avatar, undefined, 'legacy snapshots retain their display fallback');
});


test('versioned summary receipts keep complete-document parsing while unversioned receipts keep legacy extraction', () => {
  const data = { ok: true, executionPlan: { proposal: 'preserved' } };
  const text = JSON.stringify(data);
  for (const content of [text, '```json\n' + text + '\n```']) {
    assert.deepEqual(parseSavedTeamResponse({ text: content, parserVersion: 'complete-json@1' }), data);
  }
  for (const content of ['Private explanation: ' + text, text + ' trailing explanation', text + ' ' + text,
    '```json\n' + text, text.slice(0, -1)]) {
    assert.throws(() => parseSavedTeamResponse({ text: content, parserVersion: 'complete-json@1' }), /LLM_INVALID_JSON/);
    assert.throws(() => parseSavedTeamResponse({ text: content, data, parserVersion: 'complete-json@1' }), /LLM_INVALID_JSON/);
  }
  const legacyText = 'Historical explanation: ' + text;
  assert.deepEqual(parseSavedTeamResponse({ text: legacyText }), data);
  assert.deepEqual(parseSavedTeamResponse({ text: 'Historical unreadable text', data }), data);
  assert.throws(() => parseSavedTeamResponse({ text, parserVersion: 'unknown-version' }), /LLM_INVALID_JSON/);
  assert.throws(() => parseSavedTeamResponse({ text, parserVersion: 'complete-json@1', responseErrorCode: 'LLM_OUTPUT_REJECTED' }),
    { message: 'LLM_OUTPUT_REJECTED' });
});

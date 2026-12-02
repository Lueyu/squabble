import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { LlmBudgetService } from './llm-budget.service';
import { DEFAULT_LLM_BUDGET, modelInputBudget } from './llm-budget.rules';
import { RuntimeJournalService } from '../research-runtime/runtime-journal.service';
import { RuntimeDispatchService } from '../research-runtime/runtime-dispatch.service';
import { canonicalHash } from '../research-runtime/runtime-contract';
import { assertModelCostCeiling } from '../../database/model-cost-ceiling';
import { readTeamCommissionCost } from '../teams/team-cost';

async function fixture(run: (context: { client: postgres.Sql; budgets: LlmBudgetService;
  journal: RuntimeJournalService; owner: string; db: ReturnType<typeof drizzle> }) => Promise<void>) {
  const url = process.env.BUDGET_TEST_DATABASE_URL;
  assert.ok(url && /test/iu.test(new URL(url).pathname), 'BUDGET_TEST_DATABASE_URL must explicitly identify a disposable test DB');
  const ns = `pricing_${randomUUID().replaceAll('-', '')}`;
  const admin = postgres(url, { max: 1, onnotice: () => {} });
  const client = postgres(url, { max: 5, onnotice: () => {}, connection: { search_path: ns } });
  try {
    await admin.unsafe(`create schema ${ns}`);
    await client.unsafe(readFileSync('scripts/db/01_schema.sql', 'utf8'));
    const owner = randomUUID();
    await client`insert into users(id,username,password_hash) values(${owner},${owner.slice(0, 24)},'test')`;
    const db = drizzle(client);
    await run({ client, db, owner, budgets: new LlmBudgetService(db),
      journal: new RuntimeJournalService(db, 'wave2-test-encryption-key-2026') });
  } finally {
    await client.end();
    await admin.unsafe(`drop schema ${ns} cascade`);
    await admin.end();
  }
}

const createInput = (owner: string) => {
  const payload = { holdings: [], cash: [], sourcePayloads: [] };
  return { identity: { owner, sessionId: randomUUID(), cycleId: randomUUID(), revision: 1,
    memberId: 'analyst', turn: 0, executionAttempt: 1 }, driver: 'controlled' as const,
    frozenInput: { version: 1 as const, payload, payloadHash: canonicalHash(payload), datasets: [], datasetVersionIds: [] },
    policy: { loopOwner: 'runtime', maxModelRequestsPerStep: 1, sdkRetries: 0, sdkToolExecution: false,
      sdkToolApproval: false, providerExecutedWrites: false, fallback: null, maxSteps: 6, maxTools: 24 } };
};
const request = { taskId: 'task', model: 'gpt-4o', providerBaseUrl: 'https://api.openai.com/v1',
  messages: [{ role: 'user', content: '财报净利润与现金流 Financial statements' }], maxOutputTokens: 100 };

test('encrypted runtime response preserves cached/reasoning usage into settlement and team cost', async () => fixture(async ({ client, db, budgets, journal, owner }) => {
  const input = createInput(owner), run = await journal.create(input);
  const lease = (await journal.claim(owner, run.id))!;
  const { step } = await journal.beginStep(owner, run.id, lease.token, { index: 0, request, model: request.model }, async (tx, identity) => {
    const reservation = await budgets.reserve(owner, { ...request, ...identity }, undefined, tx);
    return { budgetId: reservation.id };
  });
  const response = { text: 'private financial answer', toolCalls: [], finishReason: 'stop', providerRequestId: 'receipt',
    usage: { inputTokens: 1000, cachedInputTokens: 800, outputTokens: 100, reasoningTokens: 30, totalTokens: 1100 } };
  await journal.receive(owner, run.id, step.id, response);
  const [stored] = await client`select response_enc from agent_runtime_steps where id=${step.id}`;
  assert.ok(!stored.response_enc.includes('private financial answer'));
  assert.deepEqual(await journal.response(owner, run.id, step.id), response);
  await new RuntimeDispatchService(budgets, db).settle(owner, step.budgetId!, response.usage);
  const [row] = await client`select * from llm_budget_usage where id=${step.budgetId!}`;
  assert.equal(row.cached_input_tokens, 800);
  assert.equal(row.reasoning_tokens, 30);
  assert.equal(row.cost_usd, '0.00250000');
  await budgets.saveSettings(owner, { ...DEFAULT_LLM_BUDGET, inputUsdPerMillion: 100, outputUsdPerMillion: 100 });
  assert.equal((await budgets.getUsage(owner)).estimatedCostUsd, 0.0025, 'old calls never use current prices');
  const commission = { ownerId: owner, rootBudgetTaskId: 'task', sessionId: null,
    budgetLimit: { ceiling: { amount: '1', currency: 'USD' } } };
  const cost = await readTeamCommissionCost(db, commission as never);
  assert.equal(Number(cost.confirmed.amount), 0.0025);
}));

test('reservation freezes zero overrides, keeps private endpoint prices unknown and protects legacy null costs', async () => fixture(async ({ client, db, budgets, owner }) => {
  const unknown = await budgets.reserve(owner, { ...request, providerBaseUrl: 'https://private.example/v1' });
  assert.equal((await client`select cost_usd from llm_budget_usage where id=${unknown.id}`)[0].cost_usd, null);
  await budgets.saveSettings(owner, { ...DEFAULT_LLM_BUDGET, inputUsdPerMillion: 0, outputUsdPerMillion: 2 });
  const priced = await budgets.reserve(owner, request);
  assert.equal((await client`select cost_usd from llm_budget_usage where id=${priced.id}`)[0].cost_usd, '0.00020000');
  await budgets.settle(owner, priced.id, { prompt_tokens: 1000, completion_tokens: 100, prompt_tokens_details: { cached_tokens: 900 } });
  // A genuine old row has no rate snapshot. Newly configured prices cannot make it known.
  await client`insert into llm_budget_usage(owner,task_id,purpose,model,input_tokens,output_tokens,max_output_tokens,reserved_tokens,charged_tokens,status)
    values(${owner},'legacy','test','gpt-4o',100,100,100,200,200,'failed_unknown')`;
  const cost = await readTeamCommissionCost(db, { ownerId: owner, rootBudgetTaskId: 'legacy', sessionId: null,
    budgetLimit: { ceiling: { amount: '1', currency: 'USD' } } } as never);
  assert.equal(cost.reserved.amount, null);
  assert.equal(cost.externalUsageUnknown, true);
  assert.equal((await budgets.getUsage(owner)).estimatedCostUsd, null);
}));

test('orphan reconciliation requires expired terminal lease, no active dispatch, and never releases tokens or cost', async () => fixture(async ({ client, budgets, journal, owner }) => {
  const run = await journal.create(createInput(owner));
  const lease = (await journal.claim(owner, run.id))!;
  const { step } = await journal.beginStep(owner, run.id, lease.token, { index: 0, request, model: request.model }, async (tx, identity) => {
    const reservation = await budgets.reserve(owner, { ...request, ...identity }, undefined, tx);
    return { budgetId: reservation.id };
  });
  const [before] = await client`select charged_tokens,cost_usd from llm_budget_usage where id=${step.budgetId!}`;
  assert.equal(await budgets.reconcileOrphanReservations(owner), 0);
  await client`update agent_runtime_runs set lease_until=now()-interval '1 minute' where id=${run.id}`;
  await journal.recover(owner, run.id);
  assert.equal(await budgets.reconcileOrphanReservations(owner), 0, 'expired dispatch is still unresolved');
  await journal.settleUnknown(owner, run.id);
  assert.equal(await budgets.reconcileOrphanReservations(owner), 1);
  const [after] = await client`select charged_tokens,cost_usd,status from llm_budget_usage where id=${step.budgetId!}`;
  assert.equal(after.charged_tokens, before.charged_tokens);
  assert.equal(after.cost_usd, before.cost_usd);
  assert.equal(after.status, 'failed_unknown');
  assert.equal(await budgets.reconcileOrphanReservations(owner), 0);
}));


test('cost ceiling counts the new reservation and refuses old null-rate rows instead of summing them as zero', async () => fixture(async ({ client, db, budgets, owner }) => {
  const frozen = { inputUsdPerMillion: null, outputUsdPerMillion: null };
  const reservation = await budgets.reserve(owner, request);
  const [row] = await client`select cost_usd from llm_budget_usage where id=${reservation.id}`;
  assert.ok(Number(row.cost_usd) > 0);
  await assert.rejects(assertModelCostCeiling(db, owner, request.taskId, '0', frozen), /TEAM_BUDGET_BLOCKED/);
  await assertModelCostCeiling(db, owner, request.taskId, row.cost_usd, frozen);
  const before = (await budgets.getUsage(owner)).dayCalls;
  await assert.rejects(budgets.reserve(owner, { ...request, taskId: 'blocked-reservation' },
    () => assertModelCostCeiling(db, owner, 'blocked-reservation', '0', frozen)), /TEAM_BUDGET_BLOCKED/);
  assert.equal((await budgets.getUsage(owner)).dayCalls, before, 'rejected pre-send reservation is rolled back');
  await client`insert into llm_budget_usage(owner,task_id,purpose,model,input_tokens,output_tokens,max_output_tokens,reserved_tokens,charged_tokens,status)
    values(${owner},${request.taskId},'legacy','old',10,10,10,20,20,'failed_unknown')`;
  await assert.rejects(assertModelCostCeiling(db, owner, request.taskId, '100000', frozen), /TEAM_BUDGET_BLOCKED/);
}));


test('disabled owner limits retain unknown-model capacity but known offline models admit the same tool-sized input', async () => fixture(async ({ budgets, owner }) => {
  await budgets.saveSettings(owner, { ...DEFAULT_LLM_BUDGET, enabled: false });
  const messages = [{ role: 'system', content: '企业现金流 Financial statement '.repeat(1000) }];
  await assert.rejects(budgets.reserve(owner, { ...request, model: 'unregistered-fixture', messages }),
    error => Boolean(error && typeof error === 'object' && 'reason' in error && error.reason === 'input_tokens'));
  const admitted = await budgets.reserve(owner, { ...request, messages });
  assert.ok(admitted.inputTokens < Buffer.byteLength(messages[0].content));
  assert.equal((await budgets.getUsage(owner)).dayCalls, 1, 'only the admissible known-model request is reserved');
}));


test('disabled implicit output reserves low/high model capacities and retains unknown 4096 and omit-cap semantics', async () => fixture(async ({ budgets, owner }) => {
  const disabled = { ...DEFAULT_LLM_BUDGET, enabled: false };
  await budgets.saveSettings(owner, disabled);
  for (const item of [
    { model: 'doubao-pro-32k', output: 1024, context: 4096 },
    { model: 'gpt-4.1', output: 32768, context: 1047576 },
    { model: 'private-fixture', output: 4096, context: 8192 },
  ]) {
    const reserved = await budgets.reserve(owner, { ...request, taskId: item.model, model: item.model, maxOutputTokens: undefined });
    assert.equal(reserved.maxOutputTokens, item.output);
    assert.equal(reserved.reservedTokens, reserved.inputTokens + item.output);
    assert.equal(reserved.omitOutputLimit, true, 'a conservative ledger reservation is not a provider wire cap');
    assert.equal(modelInputBudget(item.model, disabled), item.context - item.output - 32);
    const explicit = await budgets.reserve(owner, { ...request, taskId: `${item.model}-explicit`, model: item.model, maxOutputTokens: 16 });
    assert.equal(explicit.maxOutputTokens, 16);
    assert.equal(explicit.omitOutputLimit, false);
    assert.equal(modelInputBudget(item.model, disabled, 16), item.context - 16 - 32);
  }
  await assert.rejects(budgets.reserve(owner, { ...request, model: 'doubao-pro-32k', maxOutputTokens: undefined,
    messages: [{ role: 'user', content: 'x'.repeat(4096 - 1024 - 32) }] }),
    error => Boolean(error && typeof error === 'object' && 'reason' in error && error.reason === 'input_tokens'),
    'the input gate must leave room for the same full output reservation');
}));

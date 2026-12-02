import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { LlmBudgetService } from '../llm-budget/llm-budget.service';
import { BudgetExceededException, DEFAULT_LLM_BUDGET } from '../llm-budget/llm-budget.rules';

// Only an explicitly supplied disposable database may be used by this suite.

async function budgetFixture(max: number) {
  const url = process.env.BUDGET_TEST_DATABASE_URL;
  assert.ok(url && new URL(url).pathname.includes('test'), 'Disposable budget database required');
  const schema = `budget_${randomUUID().replaceAll('-', '')}`;
  const admin = postgres(url, { max: 1, onnotice: () => {} });
  const client = postgres(url, { max, onnotice: () => {}, connection: { search_path: schema } });
  const dispose = async () => {
    await client.end();
    try { await admin.unsafe(`drop schema if exists ${schema} cascade`); }
    finally { await admin.end(); }
  };
  try {
    await admin.unsafe(`create schema ${schema}`);
    await client.unsafe(readFileSync('scripts/db/01_schema.sql', 'utf8'));
    return { client, dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
}
test('Postgres budgets serialize workers, isolate owners, persist usage and reject oversized input', {
  skip: !process.env.BUDGET_TEST_DATABASE_URL,
}, async () => {
  const { client, dispose } = await budgetFixture(8);
  const alice = randomUUID();
  const bob = randomUUID();
  try {
    for (const statement of readFileSync('scripts/db/07_llm_budget.sql', 'utf8').split(';').filter(s => s.trim())) {
      await client.unsafe(statement);
    }
    await client.unsafe(readFileSync('scripts/db/13_budget_toggle.sql', 'utf8'));
    await client`insert into users (id, username, password_hash) values
      (${alice}, ${`ba-${alice.slice(0, 8)}`}, 'test'), (${bob}, ${`bb-${bob.slice(0, 8)}`}, 'test')`;
    const one = new LlmBudgetService(drizzle(client));
    const two = new LlmBudgetService(drizzle(client));
    await one.saveSettings(alice, { ...DEFAULT_LLM_BUDGET, dailyCallLimit: 2, maxCallsPerTask: 2 });
    const request = { taskId: 'same-task', purpose: 'test', model: 'fake', messages: [{ role: 'user', content: 'fact' }] };
    const attempts = await Promise.allSettled(Array.from({ length: 6 }, (_, index) =>
      (index % 2 ? one : two).reserve(alice, request)));
    const allowed = attempts.filter(result => result.status === 'fulfilled');
    assert.equal(allowed.length, 2);
    const blocked = attempts.filter(result => result.status === 'rejected');
    assert.ok(blocked.every(result => result.status === 'rejected'
      && result.reason instanceof BudgetExceededException));
    const first = allowed[0];
    assert.equal(first.status, 'fulfilled');
    if (first.status !== 'fulfilled') throw new Error('Missing reservation');
    const reservation = first.value;
    assert.ok(reservation.reservedTokens > 1000);
    await assert.rejects(() => two.settle(bob, reservation.id, { prompt_tokens: 1, completion_tokens: 1 }));
    await one.settle(alice, reservation.id, undefined, true);
    // A late duplicate response cannot release an ambiguous failed attempt.
    await two.settle(alice, reservation.id, { prompt_tokens: 1, completion_tokens: 1 });
    const usage = await two.getUsage(alice);
    assert.equal(usage.dayCalls, 2);
    assert.equal(usage.dayTokens, reservation.reservedTokens * 2);
    assert.equal(usage.recent.find(row => row.id === reservation.id)?.status, 'failed_unknown');
    assert.equal((await one.getUsage(bob)).dayCalls, 0);
    const bobReservation = await two.reserve(bob, request);
    await two.settle(bob, bobReservation.id, { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 });
    assert.equal((await one.getUsage(bob)).dayTokens, 15);
    await assert.rejects(() => one.reserve(bob, { ...request, messages: [{ role: 'user', content: 'a'.repeat(7000) }] }),
      (error: unknown) => error instanceof BudgetExceededException && error.reason === 'input_tokens');
    assert.equal((await one.getUsage(bob)).dayCalls, 1);
    const larger = await one.reserve(bob, { ...request, taskId: 'provider-overrun' });
    await one.settle(bob, larger.id, { prompt_tokens: 100000, completion_tokens: 100000, total_tokens: 200000 });
    assert.equal((await two.getUsage(bob)).dayTokens, 200015, 'provider usage must never be clamped to reservation');
    await assert.rejects(() => two.reserve(bob, { ...request, taskId: 'after-overrun' }),
      (error: unknown) => error instanceof BudgetExceededException && error.reason === 'daily_tokens');
  } finally {
    await client`delete from users where id in (${alice}, ${bob})`;
    await dispose();
  }
});

test('Postgres task, daily, monthly caps preserve charged usage and unknown historical costs', {
  skip: !process.env.BUDGET_TEST_DATABASE_URL,
}, async (t) => {
  const { client, dispose } = await budgetFixture(3);
  const owner = randomUUID();
  try {
    await client`insert into users (id, username, password_hash) values
      (${owner}, ${`bc-${owner.slice(0, 8)}`}, 'test')`;
    const service = new LlmBudgetService(drizzle(client));
    const limits = { ...DEFAULT_LLM_BUDGET, maxInputTokens: 100, maxOutputTokens: 100,
      perTaskTokenLimit: 300, dailyTokenLimit: 600, monthlyTokenLimit: 700 };
    const request = { taskId: 'bounded-task', purpose: 'test', model: 'fake', messages: [{ role: 'user', content: 'hi' }] };
    const reason = (expected: string) => (error: unknown) =>
      error instanceof BudgetExceededException && error.reason === expected;
    await service.saveSettings(owner, limits);
    const first = await service.reserve(owner, request);
    await assert.rejects(() => service.reserve(owner, request), reason('task_tokens'));
    await service.settle(owner, first.id, { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 });
    assert.equal((await service.getUsage(owner)).estimatedCostUsd, null);
    await service.saveSettings(owner, { ...limits, inputUsdPerMillion: 2, outputUsdPerMillion: 4, maxCallsPerTask: 1 });
    assert.equal((await service.getUsage(owner)).estimatedCostUsd, null,
      'adding current rates cannot price an earlier reservation with no frozen tariff');
    await assert.rejects(() => service.reserve(owner, request), reason('task_calls'));
    await service.saveSettings(owner, limits);
    await client`update llm_budget_usage set charged_tokens = 550 where owner = ${owner}`;
    await assert.rejects(() => service.reserve(owner, { ...request, taskId: 'different-task' }), reason('daily_tokens'));
    const [{ day }] = await client`select extract(day from current_timestamp at time zone 'UTC')::integer as day`;
    await t.test('month cap includes earlier UTC days after the daily counter resets', { skip: Number(day) === 1 }, async () => {
      await client`update llm_budget_usage set charged_tokens = 650,
        created_at = date_trunc('month', current_timestamp at time zone 'UTC') at time zone 'UTC'
        where owner = ${owner}`;
      await assert.rejects(() => service.reserve(owner, { ...request, taskId: 'new-day-task' }), reason('monthly_tokens'));
      const used = await service.getUsage(owner);
      assert.equal(used.dayTokens, 0);
      assert.equal(used.monthTokens, 650);
    });
  } finally {
    await client`delete from users where id = ${owner}`;
    await dispose();
  }
});

test('switching a user budget off removes limits while keeping usage, then restores the saved caps', {
  skip: !process.env.BUDGET_TEST_DATABASE_URL,
}, async () => {
  const { client, dispose } = await budgetFixture(3);
  const owner = randomUUID();
  try {
    await client.unsafe(readFileSync('scripts/db/13_budget_toggle.sql', 'utf8'));
    await client`insert into users (id, username, password_hash) values
      (${owner}, ${`toggle-${owner.slice(0, 8)}`}, 'test')`;
    const service = new LlmBudgetService(drizzle(client));
    const limits = { ...DEFAULT_LLM_BUDGET, dailyTokenLimit: 300, monthlyTokenLimit: 300,
      perTaskTokenLimit: 300, maxInputTokens: 100, maxOutputTokens: 100,
      maxCallsPerTask: 1, dailyCallLimit: 1 };
    await service.saveSettings(owner, limits);
    const request = { taskId: 'same-task', purpose: 'test', model: 'fake',
      messages: [{ role: 'user', content: 'x'.repeat(1000) }] };
    await assert.rejects(() => service.reserve(owner, request),
      (error: unknown) => error instanceof BudgetExceededException && error.reason === 'input_tokens');
    await service.saveSettings(owner, { ...limits, enabled: false });
    const first = await service.reserve(owner, request);
    const second = await service.reserve(owner, request);
    assert.equal(first.maxOutputTokens, 4096);
    assert.equal(second.maxOutputTokens, 4096);
    assert.equal(first.omitOutputLimit, true);
    const explicitOutput = await service.reserve(owner, { ...request, maxOutputTokens: 900 });
    assert.equal(explicitOutput.maxOutputTokens, 900);
    assert.equal(explicitOutput.omitOutputLimit, false);
    await service.settle(owner, first.id, { prompt_tokens: 1000, completion_tokens: 1000 });
    const usage = await service.getUsage(owner);
    assert.equal(usage.settings.enabled, false);
    assert.equal(usage.dayCalls, 3);
    assert.ok(usage.dayTokens > limits.dailyTokenLimit);
    await service.saveSettings(owner, { ...usage.settings, enabled: true });
    assert.equal((await service.getSettings(owner)).dailyTokenLimit, 300);
    await assert.rejects(() => service.reserve(owner, { ...request, messages: [{ role: 'user', content: 'ok' }] }),
      (error: unknown) => error instanceof BudgetExceededException && error.reason === 'daily_calls');
  } finally {
    await client`delete from users where id = ${owner}`;
    await dispose();
  }
});


test('historical frozen costs survive rate changes, legacy unknown stays null, and new reservations use updated rates', {
  skip: !process.env.BUDGET_TEST_DATABASE_URL,
}, async () => {
  const { client, dispose } = await budgetFixture(3);
  const owner = randomUUID();
  try {
    await client`insert into users(id,username,password_hash) values
      (${owner}, ${`frozen-${owner.slice(0, 8)}`}, 'test')`;
    // Genuine pre-Wave-2 row: no tariff or cost columns were written by its originating build.
    const [legacy] = await client`insert into llm_budget_usage
      (owner,task_id,purpose,model,input_tokens,output_tokens,max_output_tokens,reserved_tokens,charged_tokens,status)
      values(${owner},'legacy-unknown','test','fake',10,10,100,200,20,'completed') returning id`;
    const service = new LlmBudgetService(drizzle(client));
    const request = { model: 'fake', messages: [{ role: 'user', content: 'Financial facts' }], maxOutputTokens: 100 };
    await service.saveSettings(owner, { ...DEFAULT_LLM_BUDGET, inputUsdPerMillion: 2, outputUsdPerMillion: 4 });
    const first = await service.reserve(owner, { ...request, taskId: 'priced-before-change' });
    await service.settle(owner, first.id, { prompt_tokens: 10, completion_tokens: 10 });
    await service.saveSettings(owner, { ...DEFAULT_LLM_BUDGET, inputUsdPerMillion: 7, outputUsdPerMillion: 11 });
    const second = await service.reserve(owner, { ...request, taskId: 'priced-after-change' });
    const [reserved] = await client`select input_rate,cached_input_rate,output_rate,cost_usd,status
      from llm_budget_usage where id=${second.id}`;
    assert.equal(reserved.input_rate, '7.00000000');
    assert.equal(reserved.cached_input_rate, '7.00000000');
    assert.equal(reserved.output_rate, '11.00000000');
    assert.equal(reserved.status, 'reserved');
    assert.equal(reserved.cost_usd, ((second.inputTokens * 7 + second.maxOutputTokens * 11) / 1_000_000).toFixed(8));
    await service.settle(owner, second.id, { prompt_tokens: 10, completion_tokens: 10 });
    const history = await client`select id,input_rate,output_rate,cost_usd from llm_budget_usage where owner=${owner}`;
    assert.equal(history.find(row => row.id === first.id)!.cost_usd, '0.00006000');
    assert.equal(history.find(row => row.id === first.id)!.input_rate, '2.00000000');
    assert.equal(history.find(row => row.id === first.id)!.output_rate, '4.00000000');
    assert.equal(history.find(row => row.id === second.id)!.cost_usd, '0.00018000');
    assert.equal(history.find(row => row.id === legacy.id)!.cost_usd, null);
    assert.equal(history.find(row => row.id === legacy.id)!.input_rate, null);
    const restarted = new LlmBudgetService(drizzle(client));
    const usage = await restarted.getUsage(owner);
    assert.equal(usage.estimatedCostUsd, null, 'a partial known subtotal is never a complete historical cost');
    assert.equal(usage.recent.find(row => row.id === first.id)!.costUsd, '0.00006000');
    assert.equal(usage.recent.find(row => row.id === second.id)!.costUsd, '0.00018000');
    assert.equal(usage.recent.find(row => row.id === legacy.id)!.costUsd, null);
  } finally {
    await client`delete from users where id=${owner}`;
    await dispose();
  }
});

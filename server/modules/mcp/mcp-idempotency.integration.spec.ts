/**
 * Paper order idempotency (KNOWN_ISSUES A8: "下单接口没有幂等键").
 *
 * An MCP client retries when a response is lost. Without a stored key the retry
 * becomes a second fill, so the same request must resolve to the same order.
 */
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { eq } from 'drizzle-orm';
import { readFileSync } from 'node:fs';
import { paperAccounts, paperOrders, paperPositions } from '../../database/schema';
import { PaperTradingService } from '../paper-trading/paper-trading.service';
import { simulationMarketFixture } from '../paper-trading/simulation-market.fixture';

test('a retried paper order with the same idempotency key fills once', {
  skip: !process.env.MCP_TEST_DATABASE_URL,
}, async (t) => {
  const namespace = 'mcp_idempotency_' + randomUUID().replaceAll('-', '');
  const admin = postgres(process.env.MCP_TEST_DATABASE_URL!, { max: 1, onnotice: () => {} });
  const client = postgres(process.env.MCP_TEST_DATABASE_URL!, { max: 8, onnotice: () => {}, connection: { search_path: namespace } });
  const db = drizzle(client);
  const owner = randomUUID();
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-10-30T14:00:00Z') });
  try {
    await admin.unsafe('CREATE SCHEMA ' + namespace);
    await client.unsafe(readFileSync('scripts/db/01_schema.sql', 'utf8'));
    await client.unsafe(readFileSync('scripts/db/72_paper_order_idempotency.sql', 'utf8'));

    const [account] = await db.insert(paperAccounts).values({
      owner, initialCash: '10000', cashBalance: '10000', botEnabled: true,
    }).returning();

    let notifications = 0;
    const service = new PaperTradingService(
      db,
      { getQuote: async () => ({ price: '10', market: 'US', currency: 'USD', timestamp: Date.now() }) } as never,
      { convert: async () => 1 } as never,
      { notifyUser: async () => { notifications += 1; } } as never,
      {} as never,
      {} as never,
      {} as never,
      { getSnapshot: async () => simulationMarketFixture({ price: '10', market: 'US', currency: 'USD', timestamp: Date.now() }) } as never,
    );
    Reflect.set(service, 'equityOf', async () => 10000);
    Reflect.set(service, 'dayStartEquity', async () => 10000);

    const dto = { ticker: 'AAPL', side: 'buy' as const, quantity: 1, orderType: 'market' as const };
    const key = 'mcp-retry-' + randomUUID();

    const first = await service.placeOrder(owner, dto, 'agent', undefined, false, true,
      undefined, undefined, undefined, account.id, undefined, key);
    assert.equal(first.status, 'filled');
    const notificationsAfterFirst = notifications;

    // The client lost the response and retried the identical request.
    const replay = await service.placeOrder(owner, dto, 'agent', undefined, false, true,
      undefined, undefined, undefined, account.id, undefined, key);
    assert.equal(replay.id, first.id, 'a retry must resolve to the original order');
    assert.equal(notifications, notificationsAfterFirst, 'a replay must not notify twice');

    const orders = await db.select().from(paperOrders).where(eq(paperOrders.owner, owner));
    assert.equal(orders.length, 1, 'the retry must not create a second order');
    const [balance] = await db.select().from(paperAccounts).where(eq(paperAccounts.id, account.id));
    assert.equal(Number(balance.cashBalance), 9990, 'cash is debited exactly once');
    const positions = await db.select().from(paperPositions).where(eq(paperPositions.owner, owner));
    assert.equal(positions.length, 1);
    assert.equal(Number(positions[0].shares), 1);

    // A different key is a genuinely new request and must fill again.
    const second = await service.placeOrder(owner, dto, 'agent', undefined, true, true,
      undefined, undefined, undefined, account.id, undefined, 'mcp-second-' + randomUUID());
    assert.notEqual(second.id, first.id);
    assert.equal((await db.select().from(paperOrders).where(eq(paperOrders.owner, owner))).length, 2);
  } finally {
    t.mock.timers.reset();
    await client.end();
    await admin.unsafe('DROP SCHEMA IF EXISTS ' + namespace + ' CASCADE');
    await admin.end();
  }
});

test('concurrent retries of one key still produce a single order', {
  skip: !process.env.MCP_TEST_DATABASE_URL,
}, async (t) => {
  const namespace = 'mcp_idempotency_race_' + randomUUID().replaceAll('-', '');
  const admin = postgres(process.env.MCP_TEST_DATABASE_URL!, { max: 1, onnotice: () => {} });
  const client = postgres(process.env.MCP_TEST_DATABASE_URL!, { max: 8, onnotice: () => {}, connection: { search_path: namespace } });
  const db = drizzle(client);
  const owner = randomUUID();
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-10-30T14:00:00Z') });
  try {
    await admin.unsafe('CREATE SCHEMA ' + namespace);
    await client.unsafe(readFileSync('scripts/db/01_schema.sql', 'utf8'));
    await client.unsafe(readFileSync('scripts/db/72_paper_order_idempotency.sql', 'utf8'));
    const [account] = await db.insert(paperAccounts).values({
      owner, initialCash: '10000', cashBalance: '10000', botEnabled: true,
    }).returning();

    const service = new PaperTradingService(
      db,
      { getQuote: async () => ({ price: '10', market: 'US', currency: 'USD', timestamp: Date.now() }) } as never,
      { convert: async () => 1 } as never,
      { notifyUser: async () => {} } as never,
      {} as never,
      {} as never,
      {} as never,
      { getSnapshot: async () => simulationMarketFixture({ price: '10', market: 'US', currency: 'USD', timestamp: Date.now() }) } as never,
    );
    Reflect.set(service, 'equityOf', async () => 10000);
    Reflect.set(service, 'dayStartEquity', async () => 10000);

    const dto = { ticker: 'MSFT', side: 'buy' as const, quantity: 1, orderType: 'market' as const };
    const key = 'mcp-race-' + randomUUID();
    // Both callers hold the same key: the account row lock serializes them, so
    // the second one must observe the first one's committed order.
    const results = await Promise.allSettled([1, 2].map(() =>
      service.placeOrder(owner, dto, 'agent', undefined, true, true,
        undefined, undefined, undefined, account.id, undefined, key)));
    assert.equal(results.filter((result) => result.status === 'fulfilled').length, 2,
      'a retry is not an error: both callers get the order');
    const ids = new Set(results.flatMap((result) => result.status === 'fulfilled' ? [result.value.id] : []));
    assert.equal(ids.size, 1, 'both callers must observe the same order');
    assert.equal((await db.select().from(paperOrders).where(eq(paperOrders.owner, owner))).length, 1);
  } finally {
    t.mock.timers.reset();
    await client.end();
    await admin.unsafe('DROP SCHEMA IF EXISTS ' + namespace + ' CASCADE');
    await admin.end();
  }
});

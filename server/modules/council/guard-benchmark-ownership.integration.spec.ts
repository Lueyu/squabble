import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { test } from 'node:test';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { sql } from 'drizzle-orm';
import { DriverSqlOwnership } from '../../../scripts/fixtures/w2-track4/driver-sql-ownership';

test('postgres-js pool reordering and identical SQL retain actual foreground/heartbeat ownership without double-counting', async () => {
  const context = new AsyncLocalStorage<string>();
  const ownership = new DriverSqlOwnership(() => context.getStore());
  const records: Array<{ query: string; owner?: string }> = [];
  const native = postgres('postgres://postgres:test-only@127.0.0.1:55450/squabble_w2_b4_test', { max: 1, onnotice: () => {},
    debug(connection, query) { records.push({ query, owner: ownership.observe(connection, query) }); } });
  const db = drizzle(ownership.wrap(native));
  let release = () => {}, entered = () => {};
  const hold = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  try {
    const a = context.run('foreground', () => db.transaction(async tx => {
      await tx.execute(sql`select 1 as value`); entered(); await hold;
      await tx.execute(sql`select 1 as value`);
    }));
    await started;
    const b = context.run('heartbeat', async () => db.execute(sql`select 1 as value`));
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(ownership.pendingCount, 1, 'The heartbeat query must already be waiting for the reserved connection');
    release();
    await Promise.all([a, b]);
    assert.deepEqual(records.filter(record => record.query.includes('select 1 as value')).map(record => record.owner), ['foreground', 'foreground', 'heartbeat']);
    assert.equal(records.filter(record => record.owner === 'foreground').length, 4, 'BEGIN + two SELECTs + COMMIT');
    assert.equal(records.filter(record => record.owner === 'heartbeat').length, 1);
    assert.equal(ownership.pendingCount, 0);
  } finally { release(); await native.end(); }
});

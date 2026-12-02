/**
 * Startup migration ledger tests.
 *
 * These run against a disposable PostgreSQL 16 instance supplied through
 * `MIGRATION_TEST_DATABASE_URL`. Every case creates its own schema and drops
 * it afterwards, so cases never share ledger state.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import postgres from 'postgres';
import {
  BASE_SCHEMA,
  MIGRATION_LEDGER,
  MIGRATION_LOCK_KEY,
  MigrationDriftError,
  checksumOf,
  loadMigrations,
  runStartupMigrations,
  STARTUP_MIGRATIONS,
} from '../../common/platform/migration-runner';

const url = process.env.MIGRATION_TEST_DATABASE_URL;
const skip = url
  ? false
  : 'MIGRATION_TEST_DATABASE_URL must point to a disposable PostgreSQL';
const dbDir = resolve(process.cwd(), 'scripts/db');
const schemaSql = readFileSync(resolve(dbDir, '01_schema.sql'), 'utf8');

/** Create an isolated schema and return a client scoped to it. */
async function isolatedSchema() {
  const name = `mig_${randomUUID().replace(/-/gu, '').slice(0, 16)}`;
  const admin = postgres(url as string, { max: 1 });
  await admin.unsafe(`CREATE SCHEMA "${name}"`);
  await admin.end();
  const client = postgres(url as string, {
    max: 4,
    connection: { search_path: name },
  });
  return { client, name };
}

async function dropSchema(client: postgres.Sql, name: string) {
  await client.end();
  const admin = postgres(url as string, { max: 1 });
  await admin.unsafe(`DROP SCHEMA IF EXISTS "${name}" CASCADE`);
  await admin.end();
}

/** Table names in the schema, used to compare fresh and incremental upgrades. */
async function tableNames(client: postgres.Sql): Promise<string[]> {
  const rows = await client<{ table_name: string }[]>`
    SELECT table_name FROM information_schema.tables
    WHERE table_schema = current_schema() AND table_type = 'BASE TABLE'
    ORDER BY table_name
  `;
  return rows.map((row) => row.table_name);
}

before(() => {
  assert.ok(
    STARTUP_MIGRATIONS.includes('42_user_strategy_runtime.sql'),
    'the data-repair migration must stay registered',
  );
});

test(
  'fresh database applies every migration once and records checksums',
  { skip },
  async () => {
    const { client, name } = await isolatedSchema();
    try {
      const first = await runStartupMigrations(client, { appliedBy: 'test-a' });
      assert.deepEqual(first.adopted, []);
      assert.deepEqual(first.applied, [...STARTUP_MIGRATIONS]);
      assert.deepEqual(first.skipped, []);

      const rows = await client<
        { name: string; checksum: string | null; applied_by: string | null }[]
      >`SELECT name, checksum, applied_by FROM ${client(MIGRATION_LEDGER)}`;
      // Base schema + every registry file + the legacy seed row from 03.
      assert.equal(rows.length, STARTUP_MIGRATIONS.length + 2);
      assert.ok(rows.some((row) => row.name === BASE_SCHEMA));
      assert.ok(
        rows.some(
          (row) => row.name === '2026-10-30-pause-unverifiable-default-rules',
        ),
      );
      for (const migration of loadMigrations(dbDir)) {
        const row = rows.find((candidate) => candidate.name === migration.name);
        assert.ok(row, `${migration.name} must be recorded`);
        assert.equal(row.checksum, migration.checksum);
        assert.equal(row.applied_by, 'test-a');
      }

      const second = await runStartupMigrations(client, {
        appliedBy: 'test-b',
      });
      assert.deepEqual(second.applied, []);
      assert.deepEqual(second.adopted, []);
      assert.deepEqual(second.skipped, [...STARTUP_MIGRATIONS]);
    } finally {
      await dropSchema(client, name);
    }
  },
);

test(
  'a second run does not replay the data-repair UPDATE',
  { skip },
  async () => {
    const { client, name } = await isolatedSchema();
    const owner = randomUUID();
    try {
      await runStartupMigrations(client);
      await client`
      INSERT INTO users (id, username, password_hash)
      VALUES (${owner}::uuid, 'migration-probe', 'not-a-real-hash')
    `;
      await client`
      INSERT INTO paper_accounts (id, owner, name, initial_cash, cash_balance, bot_enabled)
      VALUES (${randomUUID()}, ${owner}, 'Probe', 1000, 1000, TRUE)
    `;
      await client`
      INSERT INTO investment_policies
        (id, owner, account_id, status, revision, base_config, effective_config)
      SELECT ${randomUUID()}, ${owner}, id, 'running', 7, '{}'::jsonb, '{}'::jsonb
      FROM paper_accounts WHERE owner = ${owner}
    `;
      const before = await client<{ status: string; revision: number }[]>`
      SELECT status, revision FROM investment_policies WHERE owner = ${owner}
    `;
      assert.equal(before[0].status, 'running');

      await runStartupMigrations(client);
      await runStartupMigrations(client);

      const after = await client<{ status: string; revision: number }[]>`
      SELECT status, revision FROM investment_policies WHERE owner = ${owner}
    `;
      assert.equal(
        after[0].status,
        'running',
        'the repair UPDATE must not run again',
      );
      assert.equal(
        after[0].revision,
        7,
        'the revision counter must not be bumped again',
      );
      const accounts = await client<{ bot_enabled: boolean }[]>`
      SELECT bot_enabled FROM paper_accounts WHERE owner = ${owner}
    `;
      assert.equal(accounts[0].bot_enabled, true);
    } finally {
      await dropSchema(client, name);
    }
  },
);

test('concurrent starts serialise on the advisory lock', { skip }, async () => {
  const { client, name } = await isolatedSchema();
  const rival = postgres(url as string, {
    max: 2,
    connection: { search_path: name },
  });
  try {
    const [a, b] = await Promise.all([
      runStartupMigrations(client),
      runStartupMigrations(rival),
    ]);
    // Exactly one process applies each file; the other sees it already recorded.
    const applied = [...a.applied, ...b.applied];
    assert.deepEqual(
      [...applied].sort(),
      [...STARTUP_MIGRATIONS].sort(),
      'each migration is applied exactly once across concurrent starters',
    );
    assert.equal(new Set(applied).size, applied.length);
    const rows = await client<{ total: number }[]>`
      SELECT count(*)::int AS total FROM ${client(MIGRATION_LEDGER)}
    `;
    assert.equal(rows[0].total, STARTUP_MIGRATIONS.length + 2);
  } finally {
    await rival.end();
    await dropSchema(client, name);
  }
});

test(
  'a changed migration file fails startup instead of re-running',
  { skip },
  async () => {
    const { client, name } = await isolatedSchema();
    const directory = mkdtempSync(join(tmpdir(), 'squabble-migrations-'));
    try {
      await runStartupMigrations(client, { directory: dbDir });
      // Same registered names, but the repair file's content differs from the hash.
      for (const migration of loadMigrations(dbDir)) {
        writeFileSync(join(directory, migration.name), migration.sql);
      }
      const tampered = readFileSync(
        join(dbDir, '42_user_strategy_runtime.sql'),
        'utf8',
      );
      writeFileSync(
        join(directory, '42_user_strategy_runtime.sql'),
        `${tampered}\n-- tampered\n`,
      );
      await assert.rejects(
        runStartupMigrations(client, { directory }),
        (error: unknown) => {
          assert.ok(error instanceof MigrationDriftError);
          assert.equal(error.name_, '42_user_strategy_runtime.sql');
          assert.equal(error.actual, checksumOf(`${tampered}\n-- tampered\n`));
          return true;
        },
      );
    } finally {
      await dropSchema(client, name);
    }
  },
);

test(
  'a genuine old database adopts through 72, executes Wave 2 once, and never replays',
  { skip },
  async () => {
    const { client, name } = await isolatedSchema();
    try {
      // Genuine pre-Wave-2 schema: no billing columns, telemetry dimensions or SSE table.
      await client.unsafe(schemaSql.split('-- 69_llm_gateway_and_streaming.sql')[0]);
      const before = await client`select column_name from information_schema.columns where table_schema=current_schema() and table_name='llm_budget_usage' and column_name='cost_usd'`;
      assert.equal(before.length, 0);
      await client`DELETE FROM ${client(MIGRATION_LEDGER)}`;
      const result = await runStartupMigrations(client);
      assert.deepEqual(result.applied, ['69_llm_gateway_and_streaming.sql']);
      assert.deepEqual(result.adopted, STARTUP_MIGRATIONS.filter(name => name !== '69_llm_gateway_and_streaming.sql'));
      const columns = await client`select column_name from information_schema.columns where table_schema=current_schema() and table_name='llm_budget_usage' and column_name='cost_usd'`;
      assert.equal(columns.length, 1);
      const [wave2] = await client`select applied_at from ${client(MIGRATION_LEDGER)} where name='69_llm_gateway_and_streaming.sql'`;
      assert.deepEqual(result.skipped, []);
      const rows = await client<
        { name: string; checksum: string | null; duration_ms: number | null }[]
      >`SELECT name, checksum, duration_ms FROM ${client(MIGRATION_LEDGER)}`;
      const legacy = rows.find(
        (row) => row.name === '2026-10-30-pause-unverifiable-default-rules',
      );
      assert.ok(legacy, 'the pre-existing ledger row survives adoption');
      assert.equal(legacy.checksum, null);
      assert.equal(
        rows.filter((row) => row.duration_ms === 0).length,
        STARTUP_MIGRATIONS.length,
      );
      // Adoption is idempotent: a second boot is a no-op.
      const again = await runStartupMigrations(client);
      assert.deepEqual(again.adopted, []);
      assert.deepEqual(again.applied, []);
      assert.ok(again.skipped.includes('69_llm_gateway_and_streaming.sql'));
      const [replayed] = await client`select applied_at from ${client(MIGRATION_LEDGER)} where name='69_llm_gateway_and_streaming.sql'`;
      assert.equal(replayed.applied_at.toISOString(), wave2.applied_at.toISOString());
    } finally {
      await dropSchema(client, name);
    }
  },
);

test('incremental upgrade matches a fresh install', { skip }, async () => {
  const fresh = await isolatedSchema();
  const upgraded = await isolatedSchema();
  try {
    await runStartupMigrations(fresh.client);
    // Build the "old" database from the base schema plus the first half of the
    // registry, then let the runner apply the remainder as an upgrade.
    await upgraded.client.unsafe(schemaSql);
    const all = loadMigrations(dbDir);
    const split = Math.floor(all.length / 2);
    for (const migration of all.slice(0, split)) {
      await upgraded.client.unsafe(migration.sql);
      await upgraded.client`
        INSERT INTO ${upgraded.client(MIGRATION_LEDGER)} (name, checksum, applied_by, duration_ms)
        VALUES (${migration.name}, ${migration.checksum}, 'seed', 0)
        ON CONFLICT (name) DO NOTHING
      `;
    }
    const rest = await runStartupMigrations(upgraded.client, {
      directory: dbDir,
    });
    assert.deepEqual(
      rest.applied,
      all.slice(split).map((m) => m.name),
    );

    assert.deepEqual(
      await tableNames(upgraded.client),
      await tableNames(fresh.client),
      'stepwise upgrade must create the same tables as a fresh install',
    );
    const indexes = (sql: postgres.Sql) =>
      sql<{ indexname: string }[]>`
        SELECT indexname FROM pg_indexes
        WHERE schemaname = current_schema() ORDER BY indexname
      `;
    assert.deepEqual(
      (await indexes(upgraded.client)).map((row) => row.indexname),
      (await indexes(fresh.client)).map((row) => row.indexname),
    );
  } finally {
    await dropSchema(fresh.client, fresh.name);
    await dropSchema(upgraded.client, upgraded.name);
  }
});

test(
  'concurrent starts on max:10 and max:1 pools release the session advisory lock cleanly',
  { skip },
  async () => {
    const { client, name } = await isolatedSchema();
    const notices: string[] = [];
    const pooled = postgres(url as string, {
      max: 10,
      connection: { search_path: name },
      onnotice: (notice) => {
        if (notice.message) notices.push(notice.message);
      },
    });
    const single = postgres(url as string, {
      max: 1,
      connection: { search_path: name },
      onnotice: (notice) => {
        if (notice.message) notices.push(notice.message);
      },
    });
    try {
      const results = await Promise.all([
        runStartupMigrations(pooled, { appliedBy: 'pool-1' }),
        runStartupMigrations(pooled, { appliedBy: 'pool-2' }),
        runStartupMigrations(pooled, { appliedBy: 'pool-3' }),
        runStartupMigrations(single, { appliedBy: 'single-1' }),
      ]);
      const applied = results.flatMap((result) => result.applied);
      assert.deepEqual(
        [...applied].sort(),
        [...STARTUP_MIGRATIONS].sort(),
        'all pending migrations run once across pooled starters',
      );
      const lockObjId = Number(BigInt(MIGRATION_LOCK_KEY) & 0xffffffffn);
      const lockClassId = Number(BigInt(MIGRATION_LOCK_KEY) >> 32n);
      const locks = await pooled<{ held: number }[]>`
        SELECT count(*)::int AS held
        FROM pg_locks
        WHERE locktype = 'advisory'
          AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
          AND objsubid = 1
          AND classid = ${lockClassId}::oid
          AND objid = ${lockObjId}::oid
      `;
      assert.equal(
        locks[0].held,
        0,
        'the startup lock in this database must be released once all starters return',
      );
      assert.equal(
        notices.some((msg) => msg.includes("you don't own a lock")),
        false,
        'unlock must run on the exact reserved connection that acquired the lock',
      );
    } finally {
      await single.end();
      await pooled.end();
      await dropSchema(client, name);
    }
  },
);

test(
  'CRLF and LF line endings compute identical checksums without false drift',
  { skip },
  async () => {
    const sampleLf = 'SELECT 1;\n-- line two\n';
    const sampleCrlf = 'SELECT 1;\r\n-- line two\r\n';
    assert.equal(checksumOf(sampleCrlf), checksumOf(sampleLf));

    const { client, name } = await isolatedSchema();
    const lfDir = mkdtempSync(join(tmpdir(), 'squabble-migrations-lf-'));
    const crlfDir = mkdtempSync(join(tmpdir(), 'squabble-migrations-crlf-'));
    try {
      const baseNormalized = schemaSql.replace(/\r\n/gu, '\n');
      writeFileSync(join(lfDir, BASE_SCHEMA), baseNormalized);
      writeFileSync(
        join(crlfDir, BASE_SCHEMA),
        baseNormalized.replace(/\n/gu, '\r\n'),
      );
      for (const migration of loadMigrations(dbDir)) {
        const normalized = migration.sql.replace(/\r\n/gu, '\n');
        writeFileSync(join(lfDir, migration.name), normalized);
        writeFileSync(
          join(crlfDir, migration.name),
          normalized.replace(/\n/gu, '\r\n'),
        );
      }

      const first = await runStartupMigrations(client, { directory: lfDir });
      assert.deepEqual(first.applied, [...STARTUP_MIGRATIONS]);

      const second = await runStartupMigrations(client, { directory: crlfDir });
      assert.deepEqual(second.applied, []);
      assert.deepEqual(second.skipped, [...STARTUP_MIGRATIONS]);
    } finally {
      rmSync(lfDir, { recursive: true, force: true });
      rmSync(crlfDir, { recursive: true, force: true });
      await dropSchema(client, name);
    }
  },
);


test('legacy Wave 2 DDL and adoption ledger roll back together when migration fails', { skip }, async () => {
  const { client, name } = await isolatedSchema();
  const directory = mkdtempSync(join(tmpdir(), 'squabble-wave2-failure-'));
  try {
    await client.unsafe(schemaSql.split('-- 69_llm_gateway_and_streaming.sql')[0]);
    await client`DELETE FROM ${client(MIGRATION_LEDGER)}`;
    for (const migration of loadMigrations(dbDir)) {
      writeFileSync(join(directory, migration.name), migration.sql
        + (migration.name === '69_llm_gateway_and_streaming.sql' ? '\nSELECT 1 / 0;' : ''));
    }
    await assert.rejects(runStartupMigrations(client, { directory }), /division by zero/);
    const columns = await client`select column_name from information_schema.columns where table_schema=current_schema()
      and table_name='llm_budget_usage' and column_name='cost_usd'`;
    assert.equal(columns.length, 0);
    const ledger = await client`select name from ${client(MIGRATION_LEDGER)}`;
    assert.equal(ledger.length, 0);
    const retry = await runStartupMigrations(client);
    assert.deepEqual(retry.applied, ['69_llm_gateway_and_streaming.sql']);
  } finally {
    rmSync(directory, { recursive: true, force: true });
    await dropSchema(client, name);
  }
});

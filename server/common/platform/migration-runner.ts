/**
 * Startup migration registry.
 *
 * The application ships additive SQL files under `scripts/db/`. Older builds
 * replayed every file on each boot with `client.unsafe`, so data-repair
 * statements (for example the `UPDATE` in `42_user_strategy_runtime.sql`)
 * ran again on every restart. This module keeps the same files but records
 * what has been applied, so a migration executes at most once per database.
 *
 * Guarantees:
 *  - One `pg_advisory_lock` guards the whole run, so concurrent replicas
 *    cannot apply DDL at the same time.
 *  - Each file runs inside its own transaction together with its ledger row;
 *    a failing file rolls back and stops startup.
 *  - A recorded migration whose file content changed fails startup with a
 *    clear drift error instead of silently re-running.
 *  - Databases created before the ledger existed are adopted through an
 *    explicit baseline, never by replaying data-repair statements.
 *
 * The ordered file list stays a literal in `server/common/platform` because
 * `scripts/db/list-startup-migrations.cjs` parses it for CI replay, and
 * `docker-compose.yml` mounts the first files for the Postgres entrypoint.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { ReservedSql, Sql } from 'postgres';

/** Ledger table shared with the pre-existing `03_agent_builder.sql` bookkeeping. */
export const MIGRATION_LEDGER = 'squabble_migrations';

/**
 * Advisory lock key for the migration run. Any constant works as long as every
 * process uses the same value; it is deliberately not derived from the database
 * name so pooled connections from one deployment agree.
 */
export const MIGRATION_LOCK_KEY = 8_942_117_320_554_001;

/**
 * The single ledger row written by `03_agent_builder.sql` and
 * `01_schema.sql` before this registry existed. It is not a SQL file, so it is
 * adopted as-is rather than hashed.
 */
const LEGACY_LEDGER_ROWS = ['2026-10-30-pause-unverifiable-default-rules'];

/**
 * Base schema file. `scripts/db/03_agent_builder.sql` and every later file
 * assume the tables it creates, so a database without it is either brand new
 * (Docker seeds it through `docker-entrypoint-initdb.d`) or unusable.
 */
export const BASE_SCHEMA = '01_schema.sql';

/**
 * Ordered startup migrations. Append new files to the end; never reorder or
 * remove entries, because the ledger records progress by name.
 *
 * This array is the single source of truth for the file order. It lives here
 * rather than in `database.provider.ts` so the provider can stay small, and
 * `scripts/db/list-startup-migrations.cjs` reads this file for CI replay.
 */
export const STARTUP_MIGRATIONS = [
  '03_agent_builder.sql',
  '04_user_api_settings.sql',
  '05_analysis_language.sql',
  '06_account_recovery.sql',
  '07_llm_budget.sql',
  '08_investment_council.sql',
  '09_builder_cadence.sql',
  '10_model_connections.sql',
  '11_research_tools.sql',
  '12_council_dialogue.sql',
  '13_budget_toggle.sql',
  '14_a2a_agents.sql',
  '15_native_agents.sql',
  '16_daily_strategy.sql',
  '17_research_memory.sql',
  '18_research_workflow.sql',
  '19_atomic_research_theses.sql',
  '20_research_memory_temporal.sql',
  '21_research_archive_jobs.sql',
  '22_research_monitors.sql',
  '23_monitor_observation_order.sql',
  '24_local_model_route.sql',
  '25_portfolio_report.sql',
  '26_research_documents.sql',
  '27_research_threads.sql',
  '28_simulation_experiments.sql',
  '29_strategy_mandates.sql',
  '30_strategy_daily_adjustments.sql',
  '31_simple_experience.sql',
  '32_autonomous_investment.sql',
  '33_simple_council.sql',
  '34_research_execution_recovery.sql',
  '35_import_batches.sql',
  '36_import_analysis_handoff.sql',
  '37_asset_ledger_integrity.sql',
  '39_user_investment_strategies.sql',
  '40_transaction_imports.sql',
  '41_portfolio_value_points.sql',
  '42_user_strategy_runtime.sql',
  '43_channel_workbench.sql',
  '44_strategy_draft_deletion.sql',
  '45_portfolio_workspace.sql',
  '46_strategy_interviews.sql',
  '47_portfolio_companions.sql',
  '48_portfolio_history.sql',
  '49_research_deletions.sql',
  '50_data_library.sql',
  '51_browser_sources.sql',
  '52_agent_telemetry.sql',
  '53_agent_tool_runtime.sql',
  '54_research_artifacts.sql',
  '55_tool_actions.sql',
  '56_tool_connections.sql',
  '57_research_compute.sql',
  '58_deep_agent_driver.sql',
  '59_capability_activation.sql',
  '60_local_compute.sql',
  '61_teams.sql',
  '62_agent_roster.sql',
  '63_team_runs.sql',
  '64_a2a_agents_runtime.sql',
  '65_agent_telemetry_identity.sql',
  '66_agent_animal_identity.sql',
  '67_portfolio_observations.sql',
  '68_team_run_unbounded_budget.sql',
  '70_model_connection_tests.sql',
  '71_team_active_names.sql',
  '72_paper_order_idempotency.sql',
  '69_llm_gateway_and_streaming.sql',
] as const;

const LEGACY_ADOPTION_MIGRATIONS = new Set<string>(STARTUP_MIGRATIONS.slice(0,
  STARTUP_MIGRATIONS.indexOf('72_paper_order_idempotency.sql') + 1));

/** Raised when a recorded migration no longer matches the file on disk. */
export class MigrationDriftError extends Error {
  constructor(
    readonly name_: string,
    readonly recorded: string | null,
    readonly actual: string,
  ) {
    super(
      `Migration ${name_} changed after it was applied (recorded checksum ` +
        `${recorded ?? 'none'}, file checksum ${actual}). Restore the applied ` +
        `file or add a new migration; startup stopped so data is not re-repaired.`,
    );
    this.name = 'MigrationDriftError';
  }
}

/** A migration file paired with its content and checksum. */
export interface LoadedMigration {
  name: string;
  sql: string;
  checksum: string;
}

/** Result of one migration run, used by tests and startup logging. */
export interface MigrationResult {
  applied: string[];
  adopted: string[];
  skipped: string[];
}

/** Options controlling how the runner treats an unrecorded legacy database. */
export interface MigrationOptions {
  /** Directory holding the SQL files; defaults to `<cwd>/scripts/db`. */
  directory?: string;
  /** Clock override for deterministic tests. */
  now?: () => Date;
  /** Identifier stored in `applied_by`; defaults to `SQUABBLE_INSTANCE_ID`. */
  appliedBy?: string;
}

/** Default directory holding the SQL files. */
function defaultDirectory(): string {
  return resolve(process.cwd(), 'scripts/db');
}

/**
 * sha256 of the LF-normalised file content, stored so drift is detectable
 * without false positives between Windows CRLF checkouts and Linux containers.
 */
export function checksumOf(sql: string): string {
  return createHash('sha256')
    .update(sql.replace(/\r\n/gu, '\n'), 'utf8')
    .digest('hex');
}

/**
 * Run `work` inside an explicit transaction on a reserved physical connection.
 *
 * `postgres@3.4.5` omits `.begin()` on the runtime `ReservedSql` wrapper, and
 * calling `sql.begin()` on the pool would deadlock a `max: 1` pool whose single
 * connection is already held by `sql.reserve()`.
 */
async function inReservedTransaction<T>(
  conn: ReservedSql,
  work: (tx: ReservedSql) => Promise<T>,
): Promise<T> {
  await conn.unsafe('BEGIN');
  try {
    const result = await work(conn);
    await conn.unsafe('COMMIT');
    return result;
  } catch (error) {
    await conn.unsafe('ROLLBACK').catch(() => undefined);
    throw error;
  }
}

/** Read and hash every registered migration, failing fast on a missing file. */
export function loadMigrations(
  directory = defaultDirectory(),
): LoadedMigration[] {
  return STARTUP_MIGRATIONS.map((name) => {
    const sql = readFileSync(resolve(directory, name), 'utf8');
    return { name, sql, checksum: checksumOf(sql) };
  });
}

/**
 * True when the base schema tables are present in the current schema.
 *
 * `agent_audit_log` is the first table `01_schema.sql` creates and every
 * install carries it, whereas later tables (`investment_policies`) arrived in
 * files this runner also replays. Probing a first-table marker keeps a
 * database that predates those later files from being mistaken for an empty
 * one, which would replay the base schema on top of existing tables.
 */
async function hasBaseSchema(sql: Sql): Promise<boolean> {
  const rows = await sql<{ present: boolean }[]>`
    SELECT to_regclass('agent_audit_log') IS NOT NULL AS present
  `;
  return rows[0]?.present === true;
}

/** Create the ledger with the columns this runner needs, tolerating old shapes. */
async function ensureLedger(sql: Sql): Promise<void> {
  await sql.unsafe(`
    CREATE TABLE IF NOT EXISTS ${MIGRATION_LEDGER} (
      name text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    ALTER TABLE ${MIGRATION_LEDGER} ADD COLUMN IF NOT EXISTS checksum text;
    ALTER TABLE ${MIGRATION_LEDGER} ADD COLUMN IF NOT EXISTS applied_by text;
    ALTER TABLE ${MIGRATION_LEDGER} ADD COLUMN IF NOT EXISTS duration_ms integer;
  `);
}

/**
 * Apply pending migrations at most once, under an advisory lock.
 *
 * A database with existing business tables and no ledger rows at all is
 * treated as a legacy install: every registered migration is recorded as
 * adopted without executing it, because the old build already replayed all of
 * them. A database that has the base schema but no registry progress (the
 * Docker first-boot shape) only skips the base schema and then applies every
 * pending file. A truly empty database executes each file in order and
 * records it.
 */
export async function runStartupMigrations(
  sql: Sql,
  options: MigrationOptions = {},
): Promise<MigrationResult> {
  const appliedBy =
    options.appliedBy ?? process.env.SQUABBLE_INSTANCE_ID ?? null;
  const now = options.now ?? (() => new Date());
  const migrations = loadMigrations(options.directory);

  const reserved = await sql.reserve();
  let locked = false;
  try {
    await reserved`SELECT pg_advisory_lock(${MIGRATION_LOCK_KEY})`;
    locked = true;
    await ensureLedger(reserved);

    const recorded = await reserved<{ name: string; checksum: string | null }[]>`
      SELECT name, checksum FROM ${reserved(MIGRATION_LEDGER)}
    `;
    const byName = new Map(recorded.map((row) => [row.name, row.checksum]));

    // A ledger with no row at all is a database that predates this registry:
    // the old build replayed every file on each boot, so adoption can record
    // progress without executing anything. A ledger that only holds the seed
    // row is different: `02_migration_ledger.sql` runs before the seeded
    // schema files on a brand-new Docker volume, so that shape means the base
    // schema is present while the registry files have not run yet. Adoption
    // would silently skip them, so such a database only skips the base schema
    // and then applies every pending file.
    const legacySchema = recorded.length === 0 && (await hasBaseSchema(reserved));
    if (legacySchema) {
      return await adoptLegacy(reserved, migrations, appliedBy, now);
    }
    if (!(await hasBaseSchema(reserved))) {
      // A brand-new database: create the base schema first, then the
      // incremental files that build on it.
      const basePath = resolve(
        options.directory ?? defaultDirectory(),
        BASE_SCHEMA,
      );
      const baseSql = readFileSync(basePath, 'utf8');
      const startedAt = Date.now();
      await inReservedTransaction(reserved, async (tx) => {
        await tx.unsafe(baseSql);
        await tx`
          INSERT INTO ${tx(MIGRATION_LEDGER)} (name, checksum, applied_by, duration_ms, applied_at)
          VALUES (${BASE_SCHEMA}, ${checksumOf(baseSql)}, ${appliedBy},
                  ${Date.now() - startedAt}, ${now().toISOString()}::timestamptz)
          ON CONFLICT (name) DO NOTHING
        `;
      });
    }

    const applied: string[] = [];
    const skipped: string[] = [];
    for (const migration of migrations) {
      const known = byName.get(migration.name);
      if (known !== undefined) {
        if (known !== null && known !== migration.checksum) {
          throw new MigrationDriftError(
            migration.name,
            known,
            migration.checksum,
          );
        }
        if (known === null) {
          // Adopted before checksums existed: record the current content once.
          await reserved`
            UPDATE ${reserved(MIGRATION_LEDGER)} SET checksum = ${migration.checksum}
            WHERE name = ${migration.name} AND checksum IS NULL
          `;
        }
        skipped.push(migration.name);
        continue;
      }
      const startedAt = Date.now();
      await inReservedTransaction(reserved, async (tx) => {
        await tx.unsafe(migration.sql);
        await tx`
          INSERT INTO ${tx(MIGRATION_LEDGER)} (name, checksum, applied_by, duration_ms, applied_at)
          VALUES (${migration.name}, ${migration.checksum}, ${appliedBy},
                  ${Date.now() - startedAt}, ${now().toISOString()}::timestamptz)
          ON CONFLICT (name) DO NOTHING
        `;
      });
      applied.push(migration.name);
    }
    return { applied, adopted: [], skipped };
  } finally {
    try {
      if (locked) {
        await reserved`SELECT pg_advisory_unlock(${MIGRATION_LOCK_KEY})`;
      }
    } finally {
      reserved.release();
    }
  }
}

/**
 * Adopt only the legacy baseline; apply Wave 2 DDL in the same transaction.
 *
 * The previous build replayed every file on every boot, so a populated
 * database already contains all of them. Recording the current checksums keeps
 * later drift detection working while guaranteeing the data-repair statements
 * never run a second time.
 */
async function adoptLegacy(
  conn: ReservedSql,
  migrations: LoadedMigration[],
  appliedBy: string | null,
  now: () => Date,
): Promise<MigrationResult> {
  // Legacy builds replayed only the old baseline through 72. Wave 2 was never present.
  const adopted = migrations.filter(migration => LEGACY_ADOPTION_MIGRATIONS.has(migration.name)).map(migration => migration.name);
  const applied: string[] = [];
  await inReservedTransaction(conn, async (tx) => {
    for (const name of LEGACY_LEDGER_ROWS) {
      await tx`
        INSERT INTO ${tx(MIGRATION_LEDGER)} (name, checksum, applied_by, applied_at)
        VALUES (${name}, NULL, ${appliedBy}, ${now().toISOString()}::timestamptz)
        ON CONFLICT (name) DO NOTHING
      `;
    }
    for (const migration of migrations) {
      if (!LEGACY_ADOPTION_MIGRATIONS.has(migration.name)) {
        await tx.unsafe(migration.sql);
        applied.push(migration.name);
      }
      await tx`
        INSERT INTO ${tx(MIGRATION_LEDGER)} (name, checksum, applied_by, duration_ms, applied_at)
        VALUES (${migration.name}, ${migration.checksum}, ${appliedBy}, 0, ${now().toISOString()}::timestamptz)
        ON CONFLICT (name) DO NOTHING
      `;
    }
  });
  return { applied, adopted, skipped: [] };
}

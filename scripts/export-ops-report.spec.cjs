'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const postgres = require('postgres');

const {
  parseArgs,
  collectOpsReport,
  formatMarkdown,
  runCli,
} = require('./export-ops-report.cjs');

const dbUrl =
  process.env.OPS_REPORT_TEST_DATABASE_URL
  || process.env.WIRING_TEST_DATABASE_URL
  || process.env.MIGRATION_TEST_DATABASE_URL
  || process.env.DATA_LIBRARY_TEST_DATABASE_URL
  || process.env.RESEARCH_TEST_DATABASE_URL;

test('parseArgs resolves defaults, flags, environment fallback and rejects invalid inputs', () => {
  const defaults = parseArgs([], { DATABASE_URL: 'postgres://localhost:55449/squabble_b1' });
  assert.equal(defaults.databaseUrl, 'postgres://localhost:55449/squabble_b1');
  assert.equal(defaults.days, 30);
  assert.equal(defaults.format, 'json');
  assert.equal(defaults.help, false);

  const explicit = parseArgs(
    ['--database-url', 'postgres://u:p@127.0.0.1:55449/db', '--days=7', '--format', 'markdown', '--schema', 'ops_test'],
    {},
  );
  assert.equal(explicit.databaseUrl, 'postgres://u:p@127.0.0.1:55449/db');
  assert.equal(explicit.days, 7);
  assert.equal(explicit.format, 'markdown');
  assert.equal(explicit.schema, 'ops_test');

  assert.equal(parseArgs(['--help'], {}).help, true);
  assert.throws(() => parseArgs([], {}), /Missing PostgreSQL connection string/);
  assert.throws(
    () => parseArgs(['--database-url', 'postgres://127.0.0.1:55449/db', '--days', '0'], {}),
    /Invalid --days/,
  );
  assert.throws(
    () => parseArgs(['--database-url', 'postgres://127.0.0.1:55449/db', '--format', 'csv'], {}),
    /Invalid --format/,
  );
  assert.throws(
    () => parseArgs(['--database-url', 'postgres://127.0.0.1:55449/db', '--schema', 'bad-schema;DROP'], {}),
    /Invalid --schema/,
  );
});

test('real PostgreSQL aggregation computes exact metrics, preserves null/UNKNOWN latencies and enforces READ ONLY', {
  skip: !dbUrl ? 'Set OPS_REPORT_TEST_DATABASE_URL or WIRING_TEST_DATABASE_URL to run PG16 ops report integration tests' : false,
}, async () => {
  const schema = `ops_report_${randomUUID().replace(/-/gu, '').slice(0, 16)}`;
  const admin = postgres(dbUrl, { max: 1, onnotice: () => {} });
  const seed = postgres(dbUrl, {
    max: 2,
    onnotice: () => {},
    connection: { search_path: schema },
  });

  const fixedNow = new Date('2026-12-01T12:00:00.000Z');
  const recent = '2026-11-29T12:00:00.000Z';
  const stale = '2026-10-01T12:00:00.000Z';

  try {
    await admin.unsafe(`CREATE SCHEMA "${schema}"`);
    await seed.unsafe(fs.readFileSync(path.resolve(__dirname, 'db/01_schema.sql'), 'utf8'));
    await seed.unsafe(fs.readFileSync(path.resolve(__dirname, 'db/52_agent_telemetry.sql'), 'utf8'));
    await seed.unsafe(fs.readFileSync(path.resolve(__dirname, 'db/53_agent_tool_runtime.sql'), 'utf8'));

    const owner = randomUUID();
    await seed`
      INSERT INTO users (id, username, password_hash)
      VALUES (${owner}::uuid, ${'ops-' + owner.slice(0, 12)}, 'not-a-real-hash')
    `;

    // 1. Seed agent_runtime_runs (4 inside 7-day window: 2 accepted, 1 provider_unknown, 1 failed; 1 outside window).
    const runIds = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const runSpecs = [
      [runIds[0], 'id-1', 'accepted', recent],
      [runIds[1], 'id-2', 'accepted', recent],
      [runIds[2], 'id-3', 'provider_unknown', recent],
      [runIds[3], 'id-4', 'failed', recent],
      [runIds[4], 'id-old', 'failed', stale],
    ];
    for (const [id, hash, state, createdAt] of runSpecs) {
      await seed`
        INSERT INTO agent_runtime_runs
          (id, owner, identity_hash, identity, driver, frozen_input_hash, frozen_input_enc, policy, state, created_at, updated_at)
        VALUES
          (${id}::uuid, ${owner}, ${hash}, '{}'::jsonb, 'controlled', 'in-hash', 'enc', '{}'::jsonb, ${state}, ${createdAt}::timestamptz, ${createdAt}::timestamptz)
      `;
    }
    await seed`
      INSERT INTO agent_runtime_events (owner, run_id, kind, code, created_at)
      VALUES
        (${owner}, ${runIds[2]}::uuid, 'error', 'PROVIDER_TIMEOUT', ${recent}::timestamptz),
        (${owner}, ${runIds[3]}::uuid, 'error', 'PROVIDER_TIMEOUT', ${recent}::timestamptz),
        (${owner}, ${runIds[3]}::uuid, 'error', 'RUNTIME_BUDGET_LIMIT', ${recent}::timestamptz)
    `;

    // 2. Seed council_sessions + council_research_tasks (4 in window: 2 accepted, 1 uncertain, 1 blocked).
    const sessionId = randomUUID();
    const cycleId = randomUUID();
    await seed`
      INSERT INTO council_sessions (id, owner, profile_version, profile_snapshot, ticker, status)
      VALUES (${sessionId}::uuid, ${owner}, 1, '{}'::jsonb, 'AAPL', 'running')
    `;
    await seed`
      INSERT INTO council_research_tasks
        (owner, session_id, cycle_id, revision, key, position, member_id, dependencies, state, reason, skills, updated_at)
      VALUES
        (${owner}, ${sessionId}::uuid, ${cycleId}::uuid, 1, 'financials', 0, 'm1', '[]'::jsonb, 'accepted', NULL, '[]'::jsonb, ${recent}::timestamptz),
        (${owner}, ${sessionId}::uuid, ${cycleId}::uuid, 1, 'business', 1, 'm1', '[]'::jsonb, 'accepted', NULL, '[]'::jsonb, ${recent}::timestamptz),
        (${owner}, ${sessionId}::uuid, ${cycleId}::uuid, 1, 'valuation', 2, 'm1', '[]'::jsonb, 'uncertain', 'REMOTE_STATUS_UNCERTAIN', '[]'::jsonb, ${recent}::timestamptz),
        (${owner}, ${sessionId}::uuid, ${cycleId}::uuid, 1, 'summary', 3, 'm1', '[]'::jsonb, 'blocked', 'Task token budget exhausted', '[]'::jsonb, ${recent}::timestamptz)
    `;

    // 3. Seed llm_budget_usage (4 in window: 2 completed, 1 reserved, 1 failed_unknown).
    await seed`
      INSERT INTO llm_budget_usage
        (id, owner, task_id, purpose, model, input_tokens, output_tokens, max_output_tokens, reserved_tokens, charged_tokens, status, created_at)
      VALUES
        (${randomUUID()}::uuid, ${owner}::uuid, 't1', 'analysis', 'm-fast', 100, 50, 200, 300, 150, 'completed', ${recent}::timestamptz),
        (${randomUUID()}::uuid, ${owner}::uuid, 't1', 'analysis', 'm-fast', 200, 100, 200, 400, 300, 'completed', ${recent}::timestamptz),
        (${randomUUID()}::uuid, ${owner}::uuid, 't2', 'analysis', 'm-fast', 150, 200, 200, 350, 350, 'reserved', ${recent}::timestamptz),
        (${randomUUID()}::uuid, ${owner}::uuid, 't3', 'analysis', 'm-fast', 120, 200, 200, 320, 320, 'failed_unknown', ${recent}::timestamptz)
    `;

    // 4. Seed telemetry_spans:
    // - `model`: 5 timed spans [100, 200, 300, 400, 1000] -> p50 = 300, p95 = 880
    // - `task`: 1 running span with duration_ms = NULL -> p50Ms = null, p95Ms = null, status = 'UNKNOWN'
    // - `agent` and `tool`: 0 spans -> p50Ms = null, p95Ms = null, status = 'UNKNOWN'
    const modelDurations = [100, 200, 300, 400, 1000];
    for (let i = 0; i < modelDurations.length; i += 1) {
      await seed`
        INSERT INTO telemetry_spans
          (owner, id, run_id, source_id, scene, title, kind, name, status, started_at, completed_at, duration_ms, error_code)
        VALUES
          (${owner}, ${'model-' + i}, 'r1', 's1', 'research', 'Model call', 'model', 'chat',
           ${i === 4 ? 'failed' : 'completed'}, ${recent}::timestamptz, ${recent}::timestamptz, ${modelDurations[i]},
           ${i === 4 ? 'LLM_OUTPUT_LIMIT' : null})
      `;
    }
    await seed`
      INSERT INTO telemetry_spans
        (owner, id, run_id, source_id, scene, title, kind, name, status, started_at, duration_ms)
      VALUES
        (${owner}, 'task-running', 'r1', 's1', 'research', 'Task span', 'task', 'workflow', 'running', ${recent}::timestamptz, NULL)
    `;

    const report = await collectOpsReport({
      databaseUrl: dbUrl,
      days: 7,
      schema,
      now: () => fixedNow,
    });

    assert.equal(report.transactionMode, 'READ ONLY');
    // Research runs assertions
    assert.equal(report.researchRuns.agentRuntimeRuns.total, 4);
    assert.equal(report.researchRuns.agentRuntimeRuns.succeededCount, 2);
    assert.equal(report.researchRuns.agentRuntimeRuns.successRate, 0.5);
    assert.equal(report.researchRuns.agentRuntimeRuns.providerUnknownCount, 1);
    assert.equal(report.researchRuns.agentRuntimeRuns.providerUnknownRate, 0.25);
    assert.deepEqual(report.researchRuns.agentRuntimeRuns.topCodes[0], { code: 'PROVIDER_TIMEOUT', count: 2 });

    assert.equal(report.researchRuns.councilResearchTasks.total, 4);
    assert.equal(report.researchRuns.councilResearchTasks.succeededCount, 2);
    assert.equal(report.researchRuns.councilResearchTasks.successRate, 0.5);
    assert.equal(report.researchRuns.councilResearchTasks.uncertainCount, 1);
    assert.equal(report.researchRuns.councilResearchTasks.uncertainRate, 0.25);
    assert.equal(report.researchRuns.councilResearchTasks.topReasons.length, 2);

    // Budget & cost assertions
    assert.equal(report.budgetAndCost.totalCalls, 4);
    assert.equal(report.budgetAndCost.settledShare, 0.5);
    assert.equal(report.budgetAndCost.reservedUnsettledShare, 0.25);
    assert.equal(report.budgetAndCost.unknownUsageShare, 0.25);
    assert.deepEqual(report.budgetAndCost.tokens, {
      inputTokens: 570,
      outputTokens: 550,
      reservedTokens: 1370,
      chargedTokens: 1120,
    });
    assert.equal(report.budgetAndCost.blockedAndLimitEvents.total, 3);
    assert.equal(report.budgetAndCost.blockedAndLimitEvents.councilBlockedTasks, 1);
    assert.equal(report.budgetAndCost.blockedAndLimitEvents.telemetryLimitSpans, 1);
    assert.equal(report.budgetAndCost.blockedAndLimitEvents.runtimeLimitEvents, 1);

    // Latency quantiles: exact SQL percentile_cont for `model`, explicit null/UNKNOWN when missing!
    assert.deepEqual(report.telemetryLatency.byKind.model, {
      totalSpans: 5,
      timedSpans: 5,
      p50Ms: 300,
      p95Ms: 880,
      status: 'OK',
    });
    assert.deepEqual(report.telemetryLatency.byKind.task, {
      totalSpans: 1,
      timedSpans: 0,
      p50Ms: null,
      p95Ms: null,
      status: 'UNKNOWN',
    });
    assert.deepEqual(report.telemetryLatency.byKind.agent, {
      totalSpans: 0,
      timedSpans: 0,
      p50Ms: null,
      p95Ms: null,
      status: 'UNKNOWN',
    });
    assert.deepEqual(report.telemetryLatency.byKind.tool, {
      totalSpans: 0,
      timedSpans: 0,
      p50Ms: null,
      p95Ms: null,
      status: 'UNKNOWN',
    });

    // Markdown output must print UNKNOWN for untimed kinds, never 0ms.
    const md = formatMarkdown(report);
    assert.match(md, /\| `model` \| 5 \| 5 \| 300\.00 ms \| 880\.00 ms \| OK \|/);
    assert.match(md, /\| `task` \| 1 \| 0 \| UNKNOWN \| UNKNOWN \| UNKNOWN \|/);
    assert.match(md, /\| `agent` \| 0 \| 0 \| UNKNOWN \| UNKNOWN \| UNKNOWN \|/);
    assert.doesNotMatch(md, /\| 0\.00 ms \|/);

    // CLI execution smoke check (JSON)
    let cliOutput = '';
    const exitCode = await runCli(
      ['--database-url', dbUrl, '--days', '30', '--format', 'json', '--schema', schema],
      {},
      { write: (chunk) => { cliOutput += chunk; } },
    );
    assert.equal(exitCode, 0);
    const parsedCli = JSON.parse(cliOutput);
    assert.equal(parsedCli.researchRuns.agentRuntimeRuns.total, 4);

    // Prove PostgreSQL enforces BEGIN TRANSACTION READ ONLY (error 25006 on any write).
    await assert.rejects(
      collectOpsReport({
        databaseUrl: dbUrl,
        days: 7,
        schema,
        onTransaction: async (conn) => {
          await conn`DELETE FROM telemetry_spans`;
        },
      }),
      (error) => {
        assert.equal(error.code, '25006', 'PostgreSQL must reject writes inside BEGIN TRANSACTION READ ONLY');
        return true;
      },
    );
  } finally {
    await seed.end();
    await admin.unsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.end();
  }
});

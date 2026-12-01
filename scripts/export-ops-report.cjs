#!/usr/bin/env node
/**
 * Read-only operational baseline & health metrics exporter (Wave 0 `0-A`).
 *
 * Connects to PostgreSQL inside an explicit `BEGIN TRANSACTION READ ONLY`
 * session and aggregates:
 *  1. Research run reliability (`agent_runtime_runs` + `agent_runtime_events`
 *     and `council_research_tasks`): totals, state distribution, success rate,
 *     `provider_unknown` / `uncertain` rate, and top error codes / reasons.
 *  2. Budget & token accounting (`llm_budget_usage` + blocked/over-limit
 *     events): total calls, settled / reserved-unsettled / unknown-usage shares,
 *     token sums, and blocked/limit error counts.
 *  3. Telemetry latency quantiles (`telemetry_spans` grouped by `kind`):
 *     exact SQL `percentile_cont(0.5)` and `percentile_cont(0.95)` over
 *     non-null `duration_ms`. Missing samples report `null` (JSON) and
 *     `UNKNOWN` (Markdown), never a fabricated `0ms`.
 */
'use strict';

const postgres = require('postgres');

const CANONICAL_SPAN_KINDS = ['task', 'agent', 'model', 'tool'];
const SAFE_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/u;

function parseArgs(argv = process.argv.slice(2), env = process.env) {
  let databaseUrl = env.DATABASE_URL || '';
  let days = 30;
  let format = 'json';
  let schema = undefined;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--database-url') {
      databaseUrl = argv[++i] || '';
    } else if (arg.startsWith('--database-url=')) {
      databaseUrl = arg.slice('--database-url='.length);
    } else if (arg === '--days') {
      days = Number(argv[++i]);
    } else if (arg.startsWith('--days=')) {
      days = Number(arg.slice('--days='.length));
    } else if (arg === '--format') {
      format = String(argv[++i] || '').toLowerCase();
    } else if (arg.startsWith('--format=')) {
      format = arg.slice('--format='.length).toLowerCase();
    } else if (arg === '--schema') {
      schema = argv[++i] || '';
    } else if (arg.startsWith('--schema=')) {
      schema = arg.slice('--schema='.length);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (help) {
    return { help: true, databaseUrl, days, format, schema };
  }
  if (!databaseUrl || typeof databaseUrl !== 'string' || !databaseUrl.trim()) {
    throw new Error('Missing PostgreSQL connection string: pass --database-url <url> or set DATABASE_URL');
  }
  if (!Number.isInteger(days) || days < 1 || days > 3650) {
    throw new Error(`Invalid --days value "${days}": expected an integer between 1 and 3650`);
  }
  if (format !== 'json' && format !== 'markdown') {
    throw new Error(`Invalid --format value "${format}": expected "json" or "markdown"`);
  }
  if (schema !== undefined && !SAFE_IDENTIFIER.test(schema)) {
    throw new Error(`Invalid --schema identifier "${schema}"`);
  }

  return { help: false, databaseUrl: databaseUrl.trim(), days, format, schema };
}

function rateOrNull(numerator, denominator) {
  if (!denominator || denominator <= 0) return null;
  return Number((numerator / denominator).toFixed(4));
}

function numberOrNull(value) {
  if (value === null || value === undefined) return null;
  const num = Number(value);
  return Number.isFinite(num) ? Number(num.toFixed(2)) : null;
}

async function tableExists(conn, tableName) {
  const rows = await conn`SELECT to_regclass(${tableName}) IS NOT NULL AS present`;
  return rows[0]?.present === true;
}

async function queryResearchRuns(conn, cutoffIso) {
  const hasRuntimeRuns = await tableExists(conn, 'agent_runtime_runs');
  const hasRuntimeEvents = await tableExists(conn, 'agent_runtime_events');
  const hasCouncilTasks = await tableExists(conn, 'council_research_tasks');

  let runtimeRuns = {
    available: hasRuntimeRuns,
    total: 0,
    byState: {},
    succeededCount: 0,
    successRate: null,
    providerUnknownCount: 0,
    providerUnknownRate: null,
    topCodes: [],
  };

  if (hasRuntimeRuns) {
    const stateRows = await conn`
      SELECT state, count(*)::int AS count
      FROM agent_runtime_runs
      WHERE created_at >= ${cutoffIso}::timestamptz
      GROUP BY state
      ORDER BY count DESC, state ASC
    `;
    const byState = {};
    let total = 0;
    for (const row of stateRows) {
      byState[row.state] = Number(row.count);
      total += Number(row.count);
    }
    const succeededCount = byState.accepted || 0;
    const providerUnknownCount = (byState.provider_unknown || 0) + (byState.settled_unknown || 0);
    let topCodes = [];
    if (hasRuntimeEvents) {
      const codeRows = await conn`
        SELECT code, count(*)::int AS count
        FROM agent_runtime_events
        WHERE created_at >= ${cutoffIso}::timestamptz
          AND code IS NOT NULL
          AND btrim(code) <> ''
        GROUP BY code
        ORDER BY count DESC, code ASC
        LIMIT 10
      `;
      topCodes = codeRows.map((row) => ({ code: row.code, count: Number(row.count) }));
    }
    runtimeRuns = {
      available: true,
      total,
      byState,
      succeededCount,
      successRate: rateOrNull(succeededCount, total),
      providerUnknownCount,
      providerUnknownRate: rateOrNull(providerUnknownCount, total),
      topCodes,
    };
  }

  let councilTasks = {
    available: hasCouncilTasks,
    total: 0,
    byState: {},
    succeededCount: 0,
    successRate: null,
    uncertainCount: 0,
    uncertainRate: null,
    topReasons: [],
  };

  if (hasCouncilTasks) {
    const stateRows = await conn`
      SELECT state, count(*)::int AS count
      FROM council_research_tasks
      WHERE updated_at >= ${cutoffIso}::timestamptz
      GROUP BY state
      ORDER BY count DESC, state ASC
    `;
    const byState = {};
    let total = 0;
    for (const row of stateRows) {
      byState[row.state] = Number(row.count);
      total += Number(row.count);
    }
    const succeededCount = byState.accepted || 0;
    const uncertainCount = byState.uncertain || 0;
    const reasonRows = await conn`
      SELECT reason, count(*)::int AS count
      FROM council_research_tasks
      WHERE updated_at >= ${cutoffIso}::timestamptz
        AND reason IS NOT NULL
        AND btrim(reason) <> ''
      GROUP BY reason
      ORDER BY count DESC, reason ASC
      LIMIT 10
    `;
    councilTasks = {
      available: true,
      total,
      byState,
      succeededCount,
      successRate: rateOrNull(succeededCount, total),
      uncertainCount,
      uncertainRate: rateOrNull(uncertainCount, total),
      topReasons: reasonRows.map((row) => ({ reason: row.reason, count: Number(row.count) })),
    };
  }

  return { agentRuntimeRuns: runtimeRuns, councilResearchTasks: councilTasks };
}

async function queryBudgetAndCost(conn, cutoffIso) {
  const hasBudgetUsage = await tableExists(conn, 'llm_budget_usage');
  const hasCouncilTasks = await tableExists(conn, 'council_research_tasks');
  const hasTelemetrySpans = await tableExists(conn, 'telemetry_spans');
  const hasRuntimeEvents = await tableExists(conn, 'agent_runtime_events');

  const usage = {
    available: hasBudgetUsage,
    totalCalls: 0,
    byStatus: {},
    settledCalls: 0,
    settledShare: null,
    reservedUnsettledCalls: 0,
    reservedUnsettledShare: null,
    unknownUsageCalls: 0,
    unknownUsageShare: null,
    tokens: {
      inputTokens: 0,
      outputTokens: 0,
      reservedTokens: 0,
      chargedTokens: 0,
    },
  };

  if (hasBudgetUsage) {
    const statusRows = await conn`
      SELECT status, count(*)::int AS count
      FROM llm_budget_usage
      WHERE created_at >= ${cutoffIso}::timestamptz
      GROUP BY status
      ORDER BY count DESC, status ASC
    `;
    let totalCalls = 0;
    const byStatus = {};
    for (const row of statusRows) {
      byStatus[row.status] = Number(row.count);
      totalCalls += Number(row.count);
    }
    const [totalsRow] = await conn`
      SELECT
        coalesce(sum(input_tokens), 0)::bigint AS input_tokens,
        coalesce(sum(output_tokens), 0)::bigint AS output_tokens,
        coalesce(sum(reserved_tokens), 0)::bigint AS reserved_tokens,
        coalesce(sum(charged_tokens), 0)::bigint AS charged_tokens
      FROM llm_budget_usage
      WHERE created_at >= ${cutoffIso}::timestamptz
    `;
    const settledCalls = byStatus.completed || 0;
    const reservedUnsettledCalls = byStatus.reserved || 0;
    const unknownUsageCalls = (byStatus.estimated || 0) + (byStatus.failed_unknown || 0);

    usage.totalCalls = totalCalls;
    usage.byStatus = byStatus;
    usage.settledCalls = settledCalls;
    usage.settledShare = rateOrNull(settledCalls, totalCalls);
    usage.reservedUnsettledCalls = reservedUnsettledCalls;
    usage.reservedUnsettledShare = rateOrNull(reservedUnsettledCalls, totalCalls);
    usage.unknownUsageCalls = unknownUsageCalls;
    usage.unknownUsageShare = rateOrNull(unknownUsageCalls, totalCalls);
    usage.tokens = {
      inputTokens: Number(totalsRow?.input_tokens ?? 0),
      outputTokens: Number(totalsRow?.output_tokens ?? 0),
      reservedTokens: Number(totalsRow?.reserved_tokens ?? 0),
      chargedTokens: Number(totalsRow?.charged_tokens ?? 0),
    };
  }

  let councilBlockedTasks = 0;
  let telemetryLimitSpans = 0;
  let runtimeLimitEvents = 0;
  const codeCounts = new Map();

  if (hasCouncilTasks) {
    const [blockedRow] = await conn`
      SELECT count(*)::int AS count
      FROM council_research_tasks
      WHERE updated_at >= ${cutoffIso}::timestamptz
        AND (state = 'blocked' OR reason ~* '(budget|limit|exhausted)')
    `;
    councilBlockedTasks = Number(blockedRow?.count ?? 0);
  }

  if (hasTelemetrySpans) {
    const rows = await conn`
      SELECT error_code AS code, count(*)::int AS count
      FROM telemetry_spans
      WHERE started_at >= ${cutoffIso}::timestamptz
        AND error_code IS NOT NULL
        AND error_code ~* '(budget|limit)'
      GROUP BY error_code
    `;
    for (const row of rows) {
      const count = Number(row.count);
      telemetryLimitSpans += count;
      codeCounts.set(row.code, (codeCounts.get(row.code) || 0) + count);
    }
  }

  if (hasRuntimeEvents) {
    const rows = await conn`
      SELECT code, count(*)::int AS count
      FROM agent_runtime_events
      WHERE created_at >= ${cutoffIso}::timestamptz
        AND code IS NOT NULL
        AND code ~* '(budget|limit)'
      GROUP BY code
    `;
    for (const row of rows) {
      const count = Number(row.count);
      runtimeLimitEvents += count;
      codeCounts.set(row.code, (codeCounts.get(row.code) || 0) + count);
    }
  }

  const byCode = [...codeCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 10)
    .map(([code, count]) => ({ code, count }));

  return {
    ...usage,
    blockedAndLimitEvents: {
      total: councilBlockedTasks + telemetryLimitSpans + runtimeLimitEvents,
      councilBlockedTasks,
      telemetryLimitSpans,
      runtimeLimitEvents,
      byCode,
    },
  };
}

async function queryTelemetryLatency(conn, cutoffIso) {
  const hasTelemetrySpans = await tableExists(conn, 'telemetry_spans');
  if (!hasTelemetrySpans) {
    return {
      available: false,
      byKind: Object.fromEntries(
        CANONICAL_SPAN_KINDS.map((kind) => [
          kind,
          { totalSpans: 0, timedSpans: 0, p50Ms: null, p95Ms: null, status: 'UNKNOWN' },
        ]),
      ),
    };
  }

  const rows = await conn`
    SELECT
      kind,
      count(*)::int AS total_spans,
      count(duration_ms)::int AS timed_spans,
      percentile_cont(0.5) WITHIN GROUP (ORDER BY duration_ms)
        FILTER (WHERE duration_ms IS NOT NULL) AS p50_ms,
      percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms)
        FILTER (WHERE duration_ms IS NOT NULL) AS p95_ms
    FROM telemetry_spans
    WHERE started_at >= ${cutoffIso}::timestamptz
    GROUP BY kind
    ORDER BY kind ASC
  `;

  const byKind = {};
  for (const kind of CANONICAL_SPAN_KINDS) {
    byKind[kind] = { totalSpans: 0, timedSpans: 0, p50Ms: null, p95Ms: null, status: 'UNKNOWN' };
  }
  for (const row of rows) {
    const timedSpans = Number(row.timed_spans);
    const p50Ms = timedSpans > 0 ? numberOrNull(row.p50_ms) : null;
    const p95Ms = timedSpans > 0 ? numberOrNull(row.p95_ms) : null;
    byKind[row.kind] = {
      totalSpans: Number(row.total_spans),
      timedSpans,
      p50Ms,
      p95Ms,
      status: timedSpans > 0 && p50Ms !== null && p95Ms !== null ? 'OK' : 'UNKNOWN',
    };
  }

  return { available: true, byKind };
}

/**
 * Collect operational metrics inside an explicit `BEGIN TRANSACTION READ ONLY`
 * transaction. Optional `onTransaction(conn)` hook lets integration tests prove
 * that write statements are rejected by PostgreSQL with `25006`.
 */
async function collectOpsReport(options) {
  const {
    databaseUrl,
    days = 30,
    schema,
    now = () => new Date(),
    onTransaction,
  } = options;

  if (schema !== undefined && !SAFE_IDENTIFIER.test(schema)) {
    throw new Error(`Invalid schema identifier "${schema}"`);
  }

  const generatedAt = now();
  const cutoff = new Date(generatedAt.getTime() - days * 24 * 60 * 60 * 1000);
  const cutoffIso = cutoff.toISOString();

  const sql = postgres(databaseUrl, {
    max: 1,
    onnotice: () => {},
    ...(schema ? { connection: { search_path: schema } } : {}),
  });

  const conn = await sql.reserve();
  let inTx = false;
  try {
    await conn.unsafe('BEGIN TRANSACTION READ ONLY');
    inTx = true;
    const [roCheck] = await conn`SHOW transaction_read_only`;
    if (roCheck?.transaction_read_only !== 'on') {
      throw new Error('Failed to enforce READ ONLY transaction mode');
    }

    if (typeof onTransaction === 'function') {
      await onTransaction(conn);
    }

    const researchRuns = await queryResearchRuns(conn, cutoffIso);
    const budgetAndCost = await queryBudgetAndCost(conn, cutoffIso);
    const telemetryLatency = await queryTelemetryLatency(conn, cutoffIso);

    await conn.unsafe('COMMIT');
    inTx = false;

    return {
      schemaVersion: 1,
      generatedAt: generatedAt.toISOString(),
      window: {
        days,
        since: cutoffIso,
        until: generatedAt.toISOString(),
      },
      transactionMode: 'READ ONLY',
      researchRuns,
      budgetAndCost,
      telemetryLatency,
    };
  } catch (error) {
    if (inTx) {
      await conn.unsafe('ROLLBACK').catch(() => undefined);
    }
    throw error;
  } finally {
    conn.release();
    await sql.end({ timeout: 5 });
  }
}

function formatRate(rate) {
  return rate === null || rate === undefined ? 'UNKNOWN' : `${(rate * 100).toFixed(2)}%`;
}

function formatMs(ms) {
  return ms === null || ms === undefined ? 'UNKNOWN' : `${ms.toFixed(2)} ms`;
}

function formatStateMap(map) {
  const entries = Object.entries(map || {});
  if (!entries.length) return 'none';
  return entries.map(([k, v]) => `${k}: ${v}`).join(', ');
}

function formatMarkdown(report) {
  const rr = report.researchRuns.agentRuntimeRuns;
  const ct = report.researchRuns.councilResearchTasks;
  const bc = report.budgetAndCost;
  const tl = report.telemetryLatency;

  const lines = [
    '# Squabble Operational Metrics Report',
    '',
    `- **Generated At**: ${report.generatedAt}`,
    `- **Window**: last ${report.window.days} day(s) (${report.window.since} -> ${report.window.until})`,
    `- **Transaction Mode**: \`${report.transactionMode}\``,
    '',
    '## 1. Research Runs',
    '',
    '### Agent Runtime Runs (`agent_runtime_runs`)',
    `- **Available**: ${rr.available}`,
    `- **Total**: ${rr.total}`,
    `- **States**: ${formatStateMap(rr.byState)}`,
    `- **Success Rate (\`accepted\`)**: ${formatRate(rr.successRate)} (${rr.succeededCount}/${rr.total})`,
    `- **Provider Unknown Rate (\`provider_unknown\` + \`settled_unknown\`)**: ${formatRate(rr.providerUnknownRate)} (${rr.providerUnknownCount}/${rr.total})`,
    `- **Top Event Codes**: ${rr.topCodes.length ? rr.topCodes.map((x) => `\`${x.code}\` (${x.count})`).join(', ') : 'none'}`,
    '',
    '### Council Research Tasks (`council_research_tasks`)',
    `- **Available**: ${ct.available}`,
    `- **Total**: ${ct.total}`,
    `- **States**: ${formatStateMap(ct.byState)}`,
    `- **Success Rate (\`accepted\`)**: ${formatRate(ct.successRate)} (${ct.succeededCount}/${ct.total})`,
    `- **Uncertain Rate (\`uncertain\`)**: ${formatRate(ct.uncertainRate)} (${ct.uncertainCount}/${ct.total})`,
    `- **Top Reasons**: ${ct.topReasons.length ? ct.topReasons.map((x) => `\`${x.reason}\` (${x.count})`).join(', ') : 'none'}`,
    '',
    '## 2. Budget & Token Accounting (`llm_budget_usage`)',
    '',
    `- **Available**: ${bc.available}`,
    `- **Total Calls**: ${bc.totalCalls}`,
    `- **Statuses**: ${formatStateMap(bc.byStatus)}`,
    `- **Settled Share (\`completed\`)**: ${formatRate(bc.settledShare)} (${bc.settledCalls}/${bc.totalCalls})`,
    `- **Reserved Unsettled Share (\`reserved\`)**: ${formatRate(bc.reservedUnsettledShare)} (${bc.reservedUnsettledCalls}/${bc.totalCalls})`,
    `- **Unknown Usage Share (\`estimated\` + \`failed_unknown\`)**: ${formatRate(bc.unknownUsageShare)} (${bc.unknownUsageCalls}/${bc.totalCalls})`,
    `- **Tokens**: input=${bc.tokens.inputTokens}, output=${bc.tokens.outputTokens}, reserved=${bc.tokens.reservedTokens}, charged=${bc.tokens.chargedTokens}`,
    `- **Blocked / Over-Limit Events**: total=${bc.blockedAndLimitEvents.total} (councilBlockedTasks=${bc.blockedAndLimitEvents.councilBlockedTasks}, telemetryLimitSpans=${bc.blockedAndLimitEvents.telemetryLimitSpans}, runtimeLimitEvents=${bc.blockedAndLimitEvents.runtimeLimitEvents})`,
    `- **Blocked / Limit Codes**: ${bc.blockedAndLimitEvents.byCode.length ? bc.blockedAndLimitEvents.byCode.map((x) => `\`${x.code}\` (${x.count})`).join(', ') : 'none'}`,
    '',
    '## 3. Telemetry Latency Quantiles (`telemetry_spans`)',
    '',
    '| Kind | Total Spans | Timed Spans | p50 | p95 | Status |',
    '| --- | ---: | ---: | ---: | ---: | --- |',
  ];

  for (const [kind, stats] of Object.entries(tl.byKind)) {
    lines.push(
      `| \`${kind}\` | ${stats.totalSpans} | ${stats.timedSpans} | ${formatMs(stats.p50Ms)} | ${formatMs(stats.p95Ms)} | ${stats.status} |`,
    );
  }

  return `${lines.join('\n')}\n`;
}

function usageText() {
  return [
    'Usage: node scripts/export-ops-report.cjs [--database-url <url>] [--days <N>] [--format json|markdown] [--schema <name>]',
    '',
    'Options:',
    '  --database-url <url>      PostgreSQL URL (defaults to DATABASE_URL)',
    '  --days <N>                Lookback window in days (default: 30)',
    '  --format json|markdown    Output format (default: json)',
    '  --schema <name>           Optional PostgreSQL search_path schema',
    '  -h, --help                Print this help text',
  ].join('\n');
}

async function runCli(argv = process.argv.slice(2), env = process.env, stdout = process.stdout) {
  const parsed = parseArgs(argv, env);
  if (parsed.help) {
    stdout.write(`${usageText()}\n`);
    return 0;
  }
  const report = await collectOpsReport(parsed);
  if (parsed.format === 'markdown') {
    stdout.write(formatMarkdown(report));
  } else {
    stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  }
  return 0;
}

if (require.main === module) {
  runCli().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}

module.exports = {
  parseArgs,
  collectOpsReport,
  formatMarkdown,
  runCli,
};

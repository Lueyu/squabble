'use strict';
const fs = require('node:fs');
const path = require('node:path');

const fixed = value => value === null || value === undefined ? 'unknown' : Number(value).toFixed(3);
const vector = values => values ? values.map(fixed).join(' / ') : 'unknown';
function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  const index = (sorted.length - 1) * p;
  const low = Math.floor(index);
  return sorted[low] + (sorted[Math.ceil(index)] - sorted[low]) * (index - low);
}

function guardSection(guard) {
  if (!guard) return 'The Guard fixture joins this report with the context and Guard changes.';
  const [old, current] = guard.component;
  const line = (label, samples, before, after) => '| ' + [
    label, samples, before.sql, after.sql,
    fixed(before.p50) + ' / ' + fixed(before.p95), fixed(after.p50) + ' / ' + fixed(after.p95),
  ].join(' | ') + ' |';
  const table = [line('Dataset and source check alone', current.samples, old, current)];
  for (const row of guard.steps) {
    for (const [name, field] of [['All guards in an intermediate model step', 'guard'], ['Offline model step including journal and fake response', 'loop']]) {
      const stats = row.versions.map(v => v[field]);
      table.push(line(row.path + ' · ' + name, stats[0].samples, ...stats.map(v => ({
        sql: v.sqlPerSample, p50: v.p50Ms, p95: v.p95Ms,
      }))));
    }
  }
  return [
    'The fixture uses ' + guard.datasetRows + ' frozen rows and ' + guard.rounds + ' measured rounds per path. It counts actual PostgreSQL statements, including transaction boundaries. The intermediate-step rows cover steps 1–4 of accepted six-step runs. The offline step includes journal operations and the fixture response. Freeze and final acceptance retain their full validation.',
    '',
    '| Measured boundary | Samples per version | Before SQL | After SQL | Before p50 / p95 ms | After p50 / p95 ms |',
    '|---|---:|---:|---:|---:|---:|', ...table, '',
    'Read the [fixture commands and methodology](../../scripts/fixtures/w2-track4/README.md). Raw samples and version hashes appear in ' +
        guard.files.map(f => '[' + path.basename(f.path) + '](../../' + f.path + ')').join(' and ') + '.',
  ].join('\n');
}

module.exports = function writeReport(evidence, root) {
  const timing = evidence.quantiles.map(row => `| ${row.mode} | ${row.n} | ${vector(row.visible_ms)} | ${vector(row.ttft_ms)} | ${vector(row.total_ms)} | ${vector(row.tpot_ms)} | ${vector(row.queue_ms)} |`).join('\n');
  const distributions = ['before', 'after'].map(mode => {
    const errors = evidence.tokenRows.map(row => Math.abs(row[`${mode}ErrorPct`]));
    return `| ${mode} | ${fixed(percentile(errors, 0.5))} | ${fixed(percentile(errors, 0.95))} | ${fixed(Math.max(...errors))} | ${errors.filter(value => value <= 10).length}/${errors.length} |`;
  }).join('\n');
  const perCase = evidence.tokenRows.filter(row => row.model === 'gpt-4.1').map(row =>
    `| ${row.id} | ${row.reference} | ${row.before} | ${row.after} | ${fixed(row.beforeErrorPct)} | ${fixed(row.afterErrorPct)} |`).join('\n');
  const batches = ['poll', 'sse'].map(mode => {
    const medians = evidence.batchQuantiles.filter(row => row.mode === mode).map(row => row.p50_ms);
    return `| ${mode} | ${medians.map(fixed).join(', ')} | ${fixed(percentile(medians, 0.5))} | ${fixed(Math.min(...medians))}–${fixed(Math.max(...medians))} |`;
  }).join('\n');
  const prefix = evidence.prefix.rows.map(row => `| ${row.mode} | ${row.commonContentTokens} | ${row.inputTokens} | ${row.cachedTokens} | ${fixed(row.eligibleRatio * 100)}% | ${row.coldCostUsd.toFixed(8)} | ${row.warmCostUsd.toFixed(8)} | ${row.twoCallTaskCostUsd.toFixed(8)} |`).join('\n');
  const hashes = Object.entries(evidence.sourceHashes).map(([file, hash]) => `| \`${file}\` | \`${hash}\` |`).join('\n');
  const report = `# Wave 2 gateway latency and token accuracy

Generated from a completed offline run: **${evidence.generatedAt}**.

**Verdict:** controlled loopback SSE exposes text before buffered completion plus polling. The fixed text-only corpus ${evidence.tokenGatePassed ? 'passes' : 'FAILS'} the ≤10% per-case error gate against an independent offline tokenizer. Two published provider receipts check the original English requests.

## Reproduce and safety boundary

From the repository root:

\x60\x60\x60powershell
node node_modules/tsx/dist/cli.mjs --tsconfig tsconfig.node.json scripts/benchmarks/w2-gateway-benchmark.cjs
\x60\x60\x60

Python must have \x60tiktoken==${evidence.reference.version}\x60 and its \x60o200k_base\x60 vocabulary already cached; the oracle disables sockets and fails rather than download missing assets. Runtime dependencies are the checkout's \x60tsx\x60, \x60pg\x60 and actual B2 \x60js-tiktoken\x60 dependency. No package installation occurs in this harness.

The default database is \x60postgres://postgres:test-only@127.0.0.1:55450/squabble_w2_bench_test\x60. Set \x60BENCHMARK_TEST_DATABASE_URL\x60 to use another explicitly authorized loopback database whose name contains \x60test\x60. This run used \x60${evidence.database.database}\x60. The database must already exist on disposable PG16; the script does not provision or connect to another database. It verifies database identity and server major version, creates a connection-local TEMP table and drops it automatically on disconnect. It performs no application migrations, truncation, or persistent schema changes. Fixture HTTP binds only 127.0.0.1 on an ephemeral port; injected transport rejects every other origin and redirects. No dotenv, credentials, external models, provider traffic, or paid requests are needed.

The script writes \x60scripts/benchmarks/w2-gateway-evidence.json\x60 and this report. The harness checks its measured source files for changes during the timed run. Missing APIs, DB, reference vocabulary, malformed output and accuracy failures are not skipped. Run with \x60--poll-ms 250\x60 only for a fast smoke check; that is a different polling scenario and replaces the report. Defaults are the acceptance scenario.

## B1 latency: real adapter, controlled gateway

Uses actual \x60AiSdkModelAdapter.generate(request, connection)\x60 and \x60stream(request, connection, signal, observer)\x60. Both send actual HTTP requests and validate the complete returned Chinese text and final usage. The stream observer must receive nonempty text; empty role frames do not start TTFT. The gateway emits six chunks after 35 ms initial delay, with 15 ms between chunks, and finishes around 125 ms plus scheduler overhead. The old path waits for the same complete response and a real loopback GET at the next ${evidence.settings.pollMs} ms polling tick.

This is an adapter/consumer benchmark, **not** the authenticated research controller, durable event replay, React paint, or the previous production UI. Polling is fixed to a request-aligned phase and is intentionally reproducible; random production phase can save up to one polling interval. The consumer clock starts before the SDK call. The adapter starts its TTFT clock at dispatch after acquiring a provider slot, and stops it at the first visible text delta. Buffered adapter TTFT stays NULL; its consumer-visible delay is reported separately. The fixture emits no reasoning or tool events, so its observer declares outputTokenBasis='visible_text'. The reported adapter TPOT uses synthetic completion_tokens=12 and is only timing-plumbing evidence, not measured model throughput. Synthetic usage is never passed to the tokenizer accuracy gate.

${evidence.settings.batches} batches × ${evidence.settings.pairs} pairs, alternating A/B and B/A, concurrency 1; two unreported warmups. ${evidence.gatewayRequests} gateway POST requests verified; ${evidence.errors} failures. Every measurement inserted into real PG16 and then aggregated by (provider, model, mode); no JS p95 substitutes.

| Mode | n | Consumer visible p50 / p95 / p99 ms | Adapter TTFT p50 / p95 / p99 ms | Adapter total p50 / p95 / p99 ms | Synthetic TPOT p50 / p95 / p99 ms | Provider admission p50 / p95 / p99 ms |
|---|---:|---|---|---|---|---|
${timing}

| Mode | Five batch visible p50 values (ms) | Median batch p50 | Batch p50 range |
|---|---|---:|---|
${batches}

Limiter: the imposed gateway delays and fixed polling interval dominate. The shared Windows development host is not isolated; sides alternate to reduce drift. Node ${evidence.node}, ${evidence.host.cpus} logical CPUs, PG version number ${evidence.database.version}. Windows load average is unavailable. Small samples support this fixture comparison, not stable production p99/SLO estimates. No throughput or concurrency-capacity claim is made.

## B2 independent token accuracy

Reference: Python \x60tiktoken ${evidence.reference.version}\x60, \x60${evidence.reference.encoding}\x60. Implementation under test: B2's actual \x60estimateInputTokens(messages, model)\x60 and \x60countTextTokens(text, model)\x60, backed by JS tokenizer. The oracle runs in a separate process, imports no application code, and never receives estimated counts. Its vocabulary SHA-256 is \x60${evidence.reference.ranksSha256}\x60. Corpus SHA-256: \x60${evidence.corpusSha256}\x60.

12 fixed synthetic cases cover Chinese, English, mixed financial ratios, tables, JSON, risk constraints, citations, Unicode, multi-turn history and long repeated documents. No private data. Corpus was frozen before results; no correction factor was fitted. Three registry entries (gpt-4o, gpt-4.1, o3-mini) yield 36 comparisons but share one encoding: they are not 36 independent model families. Raw per-case content-only and chat counts are retained in the evidence asset. Content-only BPE counts are independently checked in addition to chat estimates.

Text-only chat framing follows the public OpenAI Cookbook convention: 3 assistant priming tokens plus 3/message plus encoded role and content. This framing is an explicit **assumption**, not a receipt. The reference implementation is independent; the framing convention is shared. Thus ≤10% proves agreement with this offline convention on this corpus, not all provider serialization. Tool schemas, images, hidden system prompts and reasoning protocols are outside the gate. Two additional English text-only cases use stored provider prompt counts published for requests selecting gpt-4o-mini. The dated notebook reports 36 prompt tokens on its counting request and 18 on its arithmetic request. Production estimates for these two requests are ${evidence.receipts.map(row => row.estimated).join(' and ')}. This verifies the two exact inputs. The mixed financial corpus uses the independent offline reference above. [Immutable notebook and captured API responses](https://github.com/openai/openai-cookbook/blob/1491eaed41a10de0e5256ccf4eeda391ed5940b3/examples/How_to_stream_completions.ipynb)

Baseline is the exact historical expression in \x60f68e779:server/modules/llm-budget/llm-budget.rules.ts\x60: UTF-8 bytes of JSON messages + 32 + 16/message. Signed error is 100 × (estimate − reference) / reference; the hard gate is **every case** absolute error ≤10%, never just mean error.

| Estimator | Absolute error p50 % | p95 % | max % | Cases ≤10% |
|---|---:|---:|---:|---:|
${distributions}

The following gpt-4.1 rows also apply to the two other tested entries; all 36 raw rows remain in JSON.

| Case | Reference tokens | Old bytes estimate | B2 estimate | Old signed error % | B2 signed error % |
|---|---:|---:|---:|---:|---:|
${perCase}

Claude, DeepSeek, Doubao and unknown gateway IDs remain outside this proof: their B2 registry entries use heuristics. An OpenAI tokenizer must not be relabeled as their ground truth. Provider-specific offline vocabularies or verified receipts are required before asserting ≤10% there.

## B6 prefix reuse and B10 cost

Calls B2's actual \x60stablePromptInput\x60 on two otherwise identical 100-holding synthetic workflow payloads whose task ID/time/goal differ. Before uses original task-first insertion order; after calls the real reorder helper. Deep equality verifies no fields were dropped. Python independently encodes the resulting actual JSON content and measures the longest identical BPE prefix. Raw payload hashes, common token counts and rates are preserved.

Cache eligibility is **modeled**, not reported by a provider: minimum 1024 common content tokens, rounded down to 128-token blocks. Counting only user-content common tokens is conservative and excludes any shared system/framing prefix. Real providers may use different serialization, minimums, retention and cache keys. This isolates the helper; it does not prove every production caller supplies identical payloads or that network caches hit.

Actual B2 \x60usageCostUsd\x60 calculates cold/warm costs, independently cross-checked against arithmetic. Registry rates for gpt-4.1: input $${evidence.prefix.price.inputUsdPerMillion}/M, cached input $${evidence.prefix.price.cachedInputUsdPerMillion}/M, output $${evidence.prefix.price.outputUsdPerMillion}/M; each response assumes 128 output tokens. A two-call task includes a cold first request and warm second request. These are simulated dollars, not savings on a real invoice.

| Order | Common content tokens | Second prompt tokens | Modeled cached tokens | Eligible input share | Cold call USD | Warm call USD | Two-call task USD |
|---|---:|---:|---:|---:|---:|---:|---:|
${prefix}

## B3 PostgreSQL quantiles and stage limits

Actual measured sample INSERT round-trip p50 / p95 / p99: **${vector(evidence.sqlQuantiles.insert_roundtrip_ms)} ms**. These measure TEMP-table writes, not Guard queries. The benchmark executes this SQL on PG16:

\x60\x60\x60sql
${evidence.aggregateSql};
\x60\x60\x60

The harness also executes the actual B3 \x60aggregateGatewayStages\x60 function through Drizzle SQL compilation on a connection-local TEMP \x60telemetry_spans\x60 relation populated with the measured samples. Both provider/model groups must match the control query's counts and p95 Total/TTFT/TPOT values exactly. Every text-only SSE sample must have positive TPOT; production PG TPOT count must equal the SSE sample count with positive p95. Buffered TPOT remains NULL with zero observed samples. Its measured query round-trip is **${fixed(evidence.productionQueryMs)} ms** (one observation, not a performance distribution). Compiled production SQL and returned stage values are in the evidence JSON.

This validates the real aggregation function, but not TelemetryService's authorization filters or application persistence/migration path: the synthetic visibility predicate is TRUE. The stream observer supplies actual provider admission time and retry count. Guard and Assemble have zero observed samples in this adapter-only workload. The production query must return the observed admission sample count and p95. The measured adapter timing callback supplies TTFT/TPOT/Total. The telemetry integration suite exercises persistence, authorization and the model-stage denominators on application tables.

## A9 Guard and intermediate model step

${guardSection(evidence.guard)}

## Scope of the measurements

The browser streaming fixture covers first text while the run is active and cursor replay after disconnect. The latency table above times the loopback adapter observer. The token and cache tables cover the named text-only inputs and the simulated tariff. Production cache retention, real invoices and deployed browser paint require separate observations.

## Provenance

Checkout HEAD at run: \x60${evidence.head}\x60. File hashes below identify the measured implementations. Raw samples are in [w2-gateway-evidence.json](../../scripts/benchmarks/w2-gateway-evidence.json).

| Source | SHA-256 |
|---|---|
${hashes}


`;
  fs.writeFileSync(path.join(root, 'docs/benchmarks/w2-gateway-ttft-and-token-accuracy.md'), report.trimEnd() + '\n');
};

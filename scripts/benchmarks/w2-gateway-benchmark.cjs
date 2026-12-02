#!/usr/bin/env node
'use strict';

// Run with tsx --tsconfig tsconfig.node.json; see the generated report for the full command.
require('reflect-metadata');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const os = require('node:os');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { performance } = require('node:perf_hooks');
const { Client } = require('pg');
const { sql } = require('drizzle-orm');
const { PgDialect } = require('drizzle-orm/pg-core');

const root = path.resolve(__dirname, '../..');
const args = process.argv.slice(2);
function option(name, fallback) {
  const index = args.indexOf(name);
  return index < 0 ? fallback : args[index + 1];
}
for (const arg of args.filter(value => value.startsWith('--'))) {
  assert(['--python', '--poll-ms', '--pairs'].includes(arg), `Unknown argument ${arg}`);
}
const databaseUrl = process.env.BENCHMARK_TEST_DATABASE_URL
  ?? 'postgres://postgres:test-only@127.0.0.1:55450/squabble_w2_bench_test';
const databaseTarget = new URL(databaseUrl);
assert(['postgres:', 'postgresql:'].includes(databaseTarget.protocol)
  && databaseTarget.hostname === '127.0.0.1'
  && /test/iu.test(decodeURIComponent(databaseTarget.pathname.slice(1)))
  && !databaseTarget.search && !databaseTarget.hash, 'An explicit loopback test database is required');
const pollMs = Number(option('--poll-ms', '2000'));
const pairs = Number(option('--pairs', '4'));
assert(Number.isInteger(pollMs) && pollMs >= 150 && pollMs <= 3000);
assert(Number.isInteger(pairs) && pairs >= 2 && pairs <= 20);
const digest = value => createHash('sha256').update(value).digest('hex');
const read = file => fs.readFileSync(file, 'utf8');
const shaFile = file => digest(read(file));
const relative = file => path.relative(root, file).replaceAll('\\', '/');
const sourceFiles = [
  path.join(root, 'server/modules/research-core/ai-sdk-model.adapter.ts'),
  path.join(root, 'server/modules/research-core/model-stream.ts'),
  ...['llm-budget.rules.ts', 'model-registry.ts', 'prompt-prefix.ts'].map(file =>
    path.join(root, 'server/modules/llm-budget', file)),
  path.join(root, 'server/modules/telemetry/gateway-metrics.ts'),
  path.join(root, 'server/modules/research-core/gateway-resilience.ts'),
];
const sourceHashes = Object.fromEntries(sourceFiles.map(file => [relative(file), shaFile(file)]));
const { AiSdkModelAdapter } = require(sourceFiles[0]);
const rules = require(sourceFiles[2]);
const { resolveModelCapabilities } = require(sourceFiles[3]);
const { stablePromptInput } = require(sourceFiles[4]);
const { aggregateGatewayStages } = require(sourceFiles[5]);
assert.equal(typeof AiSdkModelAdapter.prototype.stream, 'function', 'B1 stream API is required');
assert.equal(typeof rules.countTextTokens, 'function', 'B2 tokenizer API is required');

function reference(messages, texts = []) {
  const input = JSON.stringify({ messages, texts });
  const output = execFileSync(option('--python', 'python'), [path.join(__dirname, 'w2-token-reference.py')], {
    input, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
    timeout: 30_000,
  });
  const result = JSON.parse(output);
  assert.equal(result.requestSha256, digest(input), 'Reference must receive identical UTF-8 input');
  return result;
}

const corpusFile = path.join(__dirname, 'w2-financial-corpus.json');
const corpus = JSON.parse(read(corpusFile)).cases;
const system = { role: 'system', content: '你是财务分析助手。Use only supplied evidence, preserve units and citations.' };
const prompts = corpus.map(item => [system, ...(item.history || []).map((content, index) => ({
  role: index % 2 ? 'assistant' : 'user', content,
})), { role: 'user', content: item.text.repeat(item.repeat || 1) }]);
const oracle = reference(prompts);
// Immutable published outputs of the OpenAI Cookbook streaming notebook (no live call).
const receipts = [
  { content: 'Count to 100, with a comma between each number and no newlines. E.g., 1, 2, 3, ...', promptTokens: 36 },
  { content: "What's 1+1? Answer in one word.", promptTokens: 18 },
].map(receipt => {
  const estimated = rules.estimateInputTokens([{ role: 'user', content: receipt.content }], 'gpt-4o-mini');
  return { ...receipt, estimated, errorPct: 100 * (estimated - receipt.promptTokens) / receipt.promptTokens };
});
const tokenRows = [];
for (const model of ['gpt-4o', 'gpt-4.1', 'o3-mini']) {
  assert.equal(resolveModelCapabilities(model).tokenizer, oracle.encoding);
  prompts.forEach((messages, index) => {
    const expected = oracle.messages[index];
    const before = Buffer.byteLength(JSON.stringify(messages), 'utf8') + 32 + messages.length * 16;
    const after = rules.estimateInputTokens(messages, model);
    const content = messages.reduce((total, message) => total + rules.countTextTokens(message.content, model), 0);
    assert.equal(content, expected.contentTokens, `Independent content BPE mismatch: ${model}/${corpus[index].id}`);
    tokenRows.push({ model, id: corpus[index].id, reference: expected.chatTokens, before, after,
      contentReference: expected.contentTokens, contentAfter: content,
      beforeErrorPct: (before - expected.chatTokens) / expected.chatTokens * 100,
      afterErrorPct: (after - expected.chatTokens) / expected.chatTokens * 100 });
  });
}

function sharedPrefix(left, right) {
  let count = 0;
  while (count < Math.min(left.length, right.length) && left[count] === right[count]) count++;
  return count;
}

function prefixBenchmark() {
  // Representative frozen workflow payload: only task ID/time/goal change between requests.
  const payload = task => ({ task: { id: `task-${task}`, now: `2026-12-02T12:0${task}:00Z`, objective: `分析风险 ${task}` },
    protocol: 'Financial analysis v1; cite evidence and preserve investment constraints.',
    holdings: Array.from({ length: 100 }, (_, index) => ({ ticker: `SYNTH-${index}`, quantity: 100 + index,
      currency: 'CNY', evidence: `annual-report:2025:p${index}`, note: '虚构持仓，仅用于离线基准' })),
    constraints: { maxSingleWeight: 0.1, noLeverage: true } });
  const original = [payload(1), payload(2)];
  const reordered = original.map(item => stablePromptInput(item));
  reordered.forEach((item, index) => assert.deepEqual(item, original[index], 'Reorder must preserve every field'));
  const texts = [...original, ...reordered].map(item => JSON.stringify(item));
  const messages = texts.map(content => [system, { role: 'user', content }]);
  const ref = reference(messages, texts);
  const price = resolveModelCapabilities('gpt-4.1').pricing;
  const result = [];
  for (const [mode, offset] of [['before', 0], ['after', 2]]) {
    const common = sharedPrefix(ref.texts[offset], ref.texts[offset + 1]);
    // Conservative: count only shared user-content BPE tokens, excluding system and framing.
    const cached = common >= 1024 ? Math.floor(common / 128) * 128 : 0;
    const inputTokens = ref.messages[offset + 1].chatTokens;
    const usage = { inputTokens, outputTokens: 128, cachedInputTokens: cached,
      chargedTokens: inputTokens + 128, reasoningTokens: 0, known: true };
    const discounted = Number(rules.usageCostUsd(usage, price));
    const cold = Number(rules.usageCostUsd({ ...usage, cachedInputTokens: 0 }, price));
    const independentlyCalculated = ((inputTokens - cached) * price.inputUsdPerMillion
      + cached * price.cachedInputUsdPerMillion + 128 * price.outputUsdPerMillion) / 1e6;
    assert(Math.abs(discounted - independentlyCalculated) <= 0.0000000051);
    result.push({ mode, commonContentTokens: common, inputTokens, cachedTokens: cached,
      eligibleRatio: cached / inputTokens, coldCostUsd: cold, warmCostUsd: discounted,
      twoCallTaskCostUsd: Number(rules.usageCostUsd({ ...usage,
        inputTokens: ref.messages[offset].chatTokens, cachedInputTokens: 0 }, price)) + discounted });
  }
  return { rows: result, price, payloadHashes: texts.map(digest), policy: 'modeled minimum 1024, blocks 128; cold first + warm second' };
}

async function gateway() {
  let sends = 0;
  const completions = new Map();
  const pieces = ['财务', '分析', '显示', '现金流', '改善', '。'];
  const server = http.createServer(async (req, res) => {
    try {
      if (req.method === 'GET') {
        const id = new URL(req.url, 'http://127.0.0.1').searchParams.get('id');
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ complete: completions.has(id), text: completions.get(id) ?? null }));
        return;
      }
      assert.equal(req.url, '/v1/chat/completions');
      let body = '';
      for await (const chunk of req) body += chunk;
      const request = JSON.parse(body);
      sends++;
      const id = request.messages.at(-1).content;
      const usage = { prompt_tokens: 32, completion_tokens: 12, total_tokens: 44 };
      const base = { id, model: request.model, created: 1 };
      if (request.stream) {
        res.setHeader('Content-Type', 'text/event-stream');
        res.flushHeaders();
        // This text-only fixture sends one empty role frame, then visible body text.
        res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: '' } }] })}\n\n`);
        await delay(35);
        for (const content of pieces) {
          res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { content } }] })}\n\n`);
          await delay(15);
        }
        res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage })}\n\n`);
        res.end('data: [DONE]\n\n');
      } else {
        await delay(35 + 15 * pieces.length);
        completions.set(id, pieces.join(''));
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ ...base, choices: [{ index: 0, finish_reason: 'stop',
          message: { role: 'assistant', content: pieces.join('') } }], usage }));
      }
    } catch (error) { res.statusCode = 500; res.end(String(error)); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const localFetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    assert.equal(url.origin, base, 'Only controlled loopback gateway is permitted');
    return fetch(input, { ...init, redirect: 'error' });
  };
  return { server, base, localFetch, sends: () => sends, expected: pieces.join('') };
}

function loadGuardEvidence() {
  const folder = path.join(root, 'scripts/fixtures/w2-track4');
  if (!fs.existsSync(folder)) return null;
  const componentFile = path.join(folder, 'guard-measurements.json');
  const fullFile = path.join(folder, 'full-guard-measurements.json');
  const component = JSON.parse(read(componentFile));
  const full = JSON.parse(read(fullFile));
  assert.equal(full.environment.datasetRows, component.datasetRows);
  assert.equal(full.methodology.paidCalls, 0);
  assert.equal(full.runs.every(run => run.failures === 0), true);
  return {
    datasetRows: component.datasetRows, rounds: full.methodology.rounds,
    fixtureVersions: [full.baseline.commit, full.after.commit],
    files: [componentFile, fullFile].map(file => ({ path: relative(file), sha256: shaFile(file) })),
    component: [component.before, component.after].map(row => ({
      samples: row.iterations, sql: row.sqlPerGuard, p50: row.p50Ms, p95: row.p95Ms,
    })),
    steps: full.summary.map(row => ({ path: row.path, versions: row.versions.map(item => ({
      version: item.version, guard: item.normalModelStepGuards, loop: item.offlineLoopStep,
      calls: item.observedGuardCallsPerStep,
    })) })),
  };
}

async function main() {
  const prefix = prefixBenchmark();
  const db = new Client({ connectionString: databaseUrl, connectionTimeoutMillis: 3000,
    statement_timeout: 5000, application_name: 'w2-isolated-benchmark' });
  const samples = [], sqlSamples = [];
  const fixture = await gateway();
  let errors = 0;
  try {
    await db.connect();
    const identity = (await db.query('SELECT current_database() AS database, current_setting(\'server_version_num\')::int AS version')).rows[0];
    assert.equal(identity.database, decodeURIComponent(databaseTarget.pathname.slice(1)));
    assert(identity.version >= 160000 && identity.version < 170000, 'PostgreSQL 16 required');
    await db.query('CREATE TEMP TABLE w2_samples (batch int, mode text, provider text, model text, visible_ms float8, ttft_ms float8, total_ms float8, tpot_ms float8, queue_ms float8)');
    const adapter = new AiSdkModelAdapter(fixture.localFetch, { maxRetries: 0 });
    async function run(mode, batch, index, persist = true) {
      const request = { owner: 'synthetic-bench', connectionId: 'loopback', connectionRevision: 1,
        model: 'fixture-model', messages: [system, { role: 'user', content: `${mode}-${batch}-${index}` }],
        catalog: { catalogVersionId: 'empty', schemaHash: 'a'.repeat(64), connectionRevisions: {}, aliases: {}, descriptors: [] },
        maxOutputTokens: 64, timeoutMs: 5000 };
      const connection = { baseUrl: `${fixture.base}/v1`, apiKey: 'fictional-local-key' };
      const start = performance.now();
      let first = null, timing = null, text = '', result;
      if (mode === 'sse') {
        result = await adapter.stream(request, connection, undefined, {
          outputTokenBasis: 'visible_text',
          onText: delta => { if (delta) first ??= performance.now() - start; text += delta; return delta; },
          onTiming: value => { timing = value; },
        });
        assert.equal(text, fixture.expected);
        assert(first !== null && first >= 25, 'Headers must not count as first visible text');
      } else {
        result = await adapter.generate(request, connection);
      }
      const total = performance.now() - start;
      if (mode === 'poll') {
        const nextTick = Math.ceil(total / pollMs) * pollMs;
        await delay(Math.max(0, nextTick - total));
        const response = await fixture.localFetch(`${fixture.base}/poll?id=${encodeURIComponent(request.messages.at(-1).content)}`);
        const saved = await response.json();
        assert(saved.complete);
        assert.equal(saved.text, fixture.expected);
        first = performance.now() - start;
      }
      assert.equal(result.text, fixture.expected);
      assert.equal(result.usage.inputTokens, 32);
      assert.equal(result.usage.outputTokens, 12);
      const row = { batch, mode, visibleMs: first, ttftMs: timing?.ttftMs ?? null,
        totalMs: total, tpotMs: timing?.tpotMs ?? null, queueMs: timing?.queueMs ?? null,
        retryCount: timing?.retryCount ?? null };
      if (mode === 'sse') {
        assert(Number.isFinite(row.queueMs) && row.queueMs >= 0);
        assert(Number.isFinite(row.tpotMs) && row.tpotMs > 0, 'Text-only SSE must have observed positive TPOT');
        assert.equal(row.retryCount, 0);
      } else {
        assert.equal(row.tpotMs, null, 'Buffered completion has no visible-token timing denominator');
      }
      if (persist) {
        samples.push(row);
        const sqlStart = performance.now();
        await db.query('INSERT INTO w2_samples VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)',
          [batch, mode, 'loopback-fixture', request.model, first, row.ttftMs, total, row.tpotMs, row.queueMs]);
        sqlSamples.push(performance.now() - sqlStart);
      }
    }
    await run('poll', -1, 0, false);
    await run('sse', -1, 0, false);
    for (let batch = 0; batch < 5; batch++) {
      for (let pair = 0; pair < pairs; pair++) {
        for (const mode of (batch + pair) % 2 ? ['sse', 'poll'] : ['poll', 'sse']) {
          try { await run(mode, batch, pair); } catch (error) { errors++; throw error; }
        }
      }
    }
    const aggregateSql = `SELECT mode, provider, model, count(*)::int AS n,
      percentile_cont(ARRAY[0.5,0.95,0.99]) WITHIN GROUP (ORDER BY visible_ms) AS visible_ms,
      percentile_cont(ARRAY[0.5,0.95,0.99]) WITHIN GROUP (ORDER BY ttft_ms) AS ttft_ms,
      percentile_cont(ARRAY[0.5,0.95,0.99]) WITHIN GROUP (ORDER BY total_ms) AS total_ms,
      percentile_cont(ARRAY[0.5,0.95,0.99]) WITHIN GROUP (ORDER BY tpot_ms) AS tpot_ms,
      percentile_cont(ARRAY[0.5,0.95,0.99]) WITHIN GROUP (ORDER BY queue_ms) AS queue_ms
      FROM w2_samples GROUP BY mode, provider, model ORDER BY mode`;
    const quantiles = (await db.query(aggregateSql)).rows;
    const batchQuantiles = (await db.query(`SELECT batch, mode,
      percentile_cont(0.5) WITHIN GROUP (ORDER BY visible_ms) AS p50_ms
      FROM w2_samples GROUP BY batch, mode ORDER BY batch, mode`)).rows;
    const sqlQuantiles = (await db.query(`SELECT percentile_cont(ARRAY[0.5,0.95,0.99])
      WITHIN GROUP (ORDER BY ms) AS insert_roundtrip_ms FROM unnest($1::float8[]) AS ms`, [sqlSamples])).rows[0];
    // Connection-local shadow relation: exercise the real aggregator without application migrations/data.
    await db.query(`CREATE TEMP TABLE telemetry_spans (provider text, model text, kind text, name text,
      error_code text, completed_at timestamptz, queue_ms float8, guard_ms float8, assemble_ms float8,
      ttft_ms float8, tpot_ms float8, total_ms float8)`);
    await db.query(`INSERT INTO telemetry_spans (provider, model, kind, name, completed_at, ttft_ms, tpot_ms, total_ms, queue_ms)
      SELECT provider, model || ':' || mode, 'model', 'fixture', now(), ttft_ms, tpot_ms, total_ms, queue_ms FROM w2_samples`);
    const dialect = new PgDialect();
    const productionSql = [];
    const queryStart = performance.now();
    const productionQuantiles = await aggregateGatewayStages({ execute: async statement => {
      const query = dialect.sqlToQuery(statement);
      productionSql.push(query.sql);
      return (await db.query(query.sql, query.params)).rows;
    } }, sql`true`);
    const productionQueryMs = performance.now() - queryStart;
    for (const row of productionQuantiles) {
      const control = quantiles.find(item => row.model === `${item.model}:${item.mode}`);
      assert(control, 'Unexpected production aggregate group');
      assert.equal(row.attempts, control.n);
      assert.equal(row.stages.queue.count, control.mode === 'sse' ? control.n : 0);
      assert.equal(row.stages.queue.p95, control.queue_ms?.[1] ?? null);
      assert.equal(row.stages.guard.count, 0);
      assert.equal(row.stages.assemble.count, 0);
      assert.equal(row.stages.total.p95, control.total_ms[1]);
      assert.equal(row.stages.ttft.p95, control.ttft_ms?.[1] ?? null);
      assert.equal(row.stages.tpot.count, control.mode === 'sse' ? control.n : 0);
      assert.equal(row.stages.tpot.p95, control.tpot_ms?.[1] ?? null);
      if (control.mode === 'sse') assert(row.stages.tpot.p95 > 0);
    }
    assert.equal(productionQuantiles.length, 2);
    assert.equal(fixture.sends(), 5 * pairs * 2 + 2);
    for (const file of sourceFiles) assert.equal(shaFile(file), sourceHashes[relative(file)], `Source changed during run: ${file}; rerun`);
    const evidence = { generatedAt: new Date().toISOString(), node: process.version,
      host: { platform: os.platform(), cpus: os.cpus().length, loadAverage: os.loadavg(),
        note: 'Windows load average is unavailable; shared active development host, alternating sides' },
      head: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(),
      sourceHashes, corpusSha256: shaFile(corpusFile),
      reference: { implementation: oracle.implementation, version: oracle.version, encoding: oracle.encoding,
        ranksSha256: oracle.ranksSha256, framing: '3 assistant priming + 3/message + encoded role + encoded content' },
      database: identity, settings: { batches: 5, pairs, pollMs, firstDelayMs: 35, chunkDelayMs: 15,
        chunkCount: 6, warmupCalls: 2, concurrency: 1 }, errors, gatewayRequests: fixture.sends(),
      aggregateSql, quantiles, batchQuantiles, sqlQuantiles, samples, tokenRows, prefix,
      productionSql, productionQuantiles, productionQueryMs,
      receipts, tokenGatePassed: receipts.every(row => Math.abs(row.errorPct) <= 10) && tokenRows.every(row => Math.abs(row.afterErrorPct) <= 10),
      guard: loadGuardEvidence() };
    const output = path.join(__dirname, 'w2-gateway-evidence.json');
    fs.writeFileSync(output, `${JSON.stringify(evidence, null, 2)}\n`);
    require('./w2-benchmark-report.cjs')(evidence, root);
    console.log(JSON.stringify({ output, quantiles, sqlQuantiles,
      tokenGatePassed: evidence.tokenGatePassed, errors, requests: fixture.sends(), prefix: prefix.rows }, null, 2));
    assert(evidence.tokenGatePassed, 'Token error exceeds 10%: inspect every failing corpus row');
  } finally {
    await db.end();
    fixture.server.closeAllConnections();
    await new Promise(resolve => fixture.server.close(resolve));
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });

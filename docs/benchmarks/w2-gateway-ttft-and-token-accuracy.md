# Wave 2 gateway latency and token accuracy

Generated from a completed offline run: **2026-12-02T15:30:34.070Z**.

**Verdict:** controlled loopback SSE exposes text before buffered completion plus polling. The fixed text-only corpus passes the ≤10% per-case error gate against an independent offline tokenizer. This is not proof of provider-billed prompt accuracy or deployed browser latency. A9 Guard remains pending B4 integration.

## Reproduce and safety boundary

From the branch3 checkout:

```powershell
node node_modules/tsx/dist/cli.mjs --tsconfig tsconfig.node.json scripts/benchmarks/w2-gateway-benchmark.cjs --b2-root ../b1
```

After integrating B2 into the same checkout, omit `--b2-root ../b1`. Python must have `tiktoken==0.13.0` and its `o200k_base` vocabulary already cached; the oracle disables sockets and fails rather than download missing assets. Runtime dependencies are the checkout's `tsx`, `pg` and actual B2 `js-tiktoken` dependency. No package installation occurs in this harness.

Only `postgres://postgres:test-only@127.0.0.1:55450/squabble_w2_bench_test` is used. The database must already exist on disposable PG16; the script does not provision or connect to another database. It verifies database identity and server major version, creates a connection-local TEMP table and drops it automatically on disconnect. It performs no application migrations, truncation, or persistent schema changes. Fixture HTTP binds only 127.0.0.1 on an ephemeral port; injected transport rejects every other origin and redirects. No dotenv, credentials, external models, provider traffic, or paid requests are needed.

The script writes `scripts/benchmarks/w2-gateway-evidence.json` and this report. API/source changes during the timed run cause a hard failure; results must be regenerated once siblings stabilize. Missing APIs, DB, reference vocabulary, malformed output and accuracy failures are not skipped. Run with `--poll-ms 250` only for a fast smoke check; that is a different polling scenario and replaces the report. Defaults are the acceptance scenario.

## B1 latency: real adapter, controlled gateway

Uses actual `AiSdkModelAdapter.generate(request, connection)` and `stream(request, connection, signal, observer)`. Both send actual HTTP requests and validate the complete returned Chinese text and final usage. The stream observer must receive nonempty text; empty role frames do not start TTFT. The gateway emits six chunks after 35 ms initial delay, with 15 ms between chunks, and finishes around 125 ms plus scheduler overhead. The old path waits for the same complete response and a real loopback GET at the next 2000 ms polling tick.

This is an adapter/consumer benchmark, **not** the authenticated research controller, durable event replay, React paint, or the previous production UI. Polling is fixed to a request-aligned phase and is intentionally reproducible; random production phase can save up to one polling interval. B1 starts its timing clock before SDK setup, so adapter TTFT includes that setup and is not an isolated wire-dispatch-to-first-byte measurement. Buffered adapter TTFT stays NULL; its consumer-visible delay is reported separately. The reported adapter TPOT uses synthetic completion_tokens=12 and is only timing-plumbing evidence, not measured model throughput. Synthetic usage is never passed to the tokenizer accuracy gate.

5 batches × 4 pairs, alternating A/B and B/A, concurrency 1; two unreported warmups. 42 gateway POST requests verified; 0 failures. Every measurement inserted into real PG16 and then aggregated by (provider, model, mode); no JS p95 substitutes.

| Mode | n | Consumer visible p50 / p95 / p99 ms | Adapter TTFT p50 / p95 / p99 ms | Adapter total p50 / p95 / p99 ms | Synthetic TPOT p50 / p95 / p99 ms |
|---|---:|---|---|---|---|
| poll | 20 | 2016.400 / 2025.742 / 2030.436 | unknown | 144.913 / 166.365 / 179.830 | unknown |
| sse | 20 | 54.709 / 70.097 / 102.758 | 55.000 / 70.150 / 102.830 | 221.924 / 262.899 / 284.407 | 11.773 / 14.018 / 14.295 |

| Mode | Five batch visible p50 values (ms) | Median batch p50 | Batch p50 range |
|---|---|---:|---|
| poll | 2019.562, 2013.774, 2018.045, 2016.917, 2010.015 | 2016.917 | 2010.015–2019.562 |
| sse | 56.301, 58.222, 51.274, 56.912, 54.392 | 56.301 | 51.274–58.222 |

Limiter: the imposed gateway delays and fixed polling interval dominate. The shared Windows development host is not isolated; sides alternate to reduce drift. Node v24.16.0, 8 logical CPUs, PG version number 160015. Windows load average is unavailable. Small samples support this fixture comparison, not stable production p99/SLO estimates. No throughput or concurrency-capacity claim is made.

## B2 independent token accuracy

Reference: Python `tiktoken 0.13.0`, `o200k_base`. Implementation under test: B2's actual `estimateInputTokens(messages, model)` and `countTextTokens(text, model)`, backed by JS tokenizer. The oracle runs in a separate process, imports no application code, and never receives estimated counts. Its vocabulary SHA-256 is `f406a602251cf270bb965e4396fde1106a8abe16a05f54106837001eca781a2d`. Corpus SHA-256: `b68a9a0590de1ba8a13e57721afb898b64adc3689ebf9f2a25663131967e29e3`.

12 fixed synthetic cases cover Chinese, English, mixed financial ratios, tables, JSON, risk constraints, citations, Unicode, multi-turn history and long repeated documents. No private data. Corpus was frozen before results; no correction factor was fitted. Three registry entries (gpt-4o, gpt-4.1, o3-mini) yield 36 comparisons but share one encoding: they are not 36 independent model families. Raw per-case content-only and chat counts are retained in the evidence asset. Content-only BPE counts are independently checked in addition to chat estimates.

Text-only chat framing follows the public OpenAI Cookbook convention: 3 assistant priming tokens plus 3/message plus encoded role and content. This framing is an explicit **assumption**, not a receipt. The reference implementation is independent; the framing convention is shared. Thus ≤10% proves agreement with this offline convention on this corpus, not all provider serialization. Tool schemas, images, hidden system prompts and reasoning protocols are outside the gate. To prove actual billed accuracy, use independently captured, verified provider usage for exact model revisions and exact request bodies; do not manufacture fixture usage from B2 itself. No such provider fixture was supplied.

Baseline is the exact historical expression in `f68e779:server/modules/llm-budget/llm-budget.rules.ts`: UTF-8 bytes of JSON messages + 32 + 16/message. Signed error is 100 × (estimate − reference) / reference; the hard gate is **every case** absolute error ≤10%, never just mean error.

| Estimator | Absolute error p50 % | p95 % | max % | Cases ≤10% |
|---|---:|---:|---:|---:|
| before | 355.595 | 498.113 | 498.113 | 0/36 |
| after | 0.000 | 0.000 | 0.000 | 36/36 |

The following gpt-4.1 rows also apply to the two other tested entries; all 36 raw rows remain in JSON.

| Case | Reference tokens | Old bytes estimate | B2 estimate | Old signed error % | B2 signed error % |
|---|---:|---:|---:|---:|---:|
| short-cn | 53 | 303 | 53 | 471.698 | 0.000 |
| short-en | 53 | 317 | 53 | 498.113 | 0.000 |
| mixed-ratios | 84 | 379 | 84 | 351.190 | 0.000 |
| table | 102 | 412 | 102 | 303.922 | 0.000 |
| json | 103 | 457 | 103 | 343.689 | 0.000 |
| risk | 90 | 414 | 90 | 360.000 | 0.000 |
| citations | 91 | 429 | 91 | 371.429 | 0.000 |
| unicode | 98 | 420 | 98 | 328.571 | 0.000 |
| multi-turn | 109 | 555 | 109 | 409.174 | 0.000 |
| long-bilingual | 2236 | 7769 | 2236 | 247.451 | 0.000 |
| long-numeric | 1908 | 4769 | 1908 | 149.948 | 0.000 |
| long-en | 1168 | 6369 | 1168 | 445.291 | 0.000 |

Claude, DeepSeek, Doubao and unknown gateway IDs remain outside this proof: their B2 registry entries use heuristics. An OpenAI tokenizer must not be relabeled as their ground truth. Provider-specific offline vocabularies or verified receipts are required before asserting ≤10% there.

## B6 prefix reuse and B10 cost

Calls B2's actual `stablePromptInput` on two otherwise identical 100-holding synthetic workflow payloads whose task ID/time/goal differ. Before uses original task-first insertion order; after calls the real reorder helper. Deep equality verifies no fields were dropped. Python independently encodes the resulting actual JSON content and measures the longest identical BPE prefix. Raw payload hashes, common token counts and rates are preserved.

Cache eligibility is **modeled**, not reported by a provider: minimum 1024 common content tokens, rounded down to 128-token blocks. Counting only user-content common tokens is conservative and excludes any shared system/framing prefix. Real providers may use different serialization, minimums, retention and cache keys. This isolates the helper; it does not prove every production caller supplies identical payloads or that network caches hit.

Actual B2 `usageCostUsd` calculates cold/warm costs, independently cross-checked against arithmetic. Registry rates for gpt-4.1: input $2/M, cached input $0.5/M, output $8/M; each response assumes 128 output tokens. A two-call task includes a cold first request and warm second request. These are simulated dollars, not savings on a real invoice.

| Order | Common content tokens | Second prompt tokens | Modeled cached tokens | Eligible input share | Cold call USD | Warm call USD | Two-call task USD |
|---|---:|---:|---:|---:|---:|---:|---:|
| before | 7 | 4196 | 0 | 0.000% | 0.00941600 | 0.00941600 | 0.01883200 |
| after | 4142 | 4195 | 4096 | 97.640% | 0.00941400 | 0.00327000 | 0.01268400 |

## B3 PostgreSQL quantiles and stage limits

Actual measured sample INSERT round-trip p50 / p95 / p99: **7.421 / 29.457 / 34.422 ms**. These measure TEMP-table writes, not Guard queries. The benchmark executes this SQL on PG16:

```sql
SELECT mode, provider, model, count(*)::int AS n,
      percentile_cont(ARRAY[0.5,0.95,0.99]) WITHIN GROUP (ORDER BY visible_ms) AS visible_ms,
      percentile_cont(ARRAY[0.5,0.95,0.99]) WITHIN GROUP (ORDER BY ttft_ms) AS ttft_ms,
      percentile_cont(ARRAY[0.5,0.95,0.99]) WITHIN GROUP (ORDER BY total_ms) AS total_ms,
      percentile_cont(ARRAY[0.5,0.95,0.99]) WITHIN GROUP (ORDER BY tpot_ms) AS tpot_ms
      FROM w2_samples GROUP BY mode, provider, model ORDER BY mode;
```

The harness also executes the actual B3 `aggregateGatewayStages` function through Drizzle SQL compilation on a connection-local TEMP `telemetry_spans` relation populated with the measured samples. Both provider/model groups must match the control query's counts and p95 Total/TTFT values exactly. Its measured query round-trip is **9.377 ms** (one observation, not a performance distribution). Compiled production SQL and returned stage values are in the evidence JSON.

This validates the real aggregation function, but not TelemetryService's authorization filters or application persistence/migration path: the synthetic visibility predicate is TRUE. Queue, Guard and Assemble are **unmeasured**, not zero; the real function must report count=0 for each. The measured adapter timing callback supplies TTFT/TPOT/Total. Production stage instrumentation still needs separate integrated evidence.

## A9 Guard (owned by branch4)

| Comparison | Before SQL/step | After SQL/step | Guard time quantiles |
|---|---|---|---|
| B4 integration pending | pending | pending | pending |

No stand-in SELECT or invented count is used. Import B4's real Guard benchmark evidence during integration; preserve its dataset size, query instrumentation and freeze/final-settlement boundaries.

## Coordination and remaining evidence

- B1 contract used: stream observer `onText` and `onTiming`; retain compatibility and rerun after final streaming changes. Durable Last-Event-ID replay, no duplicate sends, cancellation and browser render are separate acceptance work.
- B2 contracts used: `estimateInputTokens`, `countTextTokens`, `resolveModelCapabilities`, `stablePromptInput` and `usageCostUsd`. No sibling source was copied or changed. Rerun without `--b2-root` after integration.
- Real provider usage fixtures or independent provider-specific tokenizers are still required for broad billed-token ≤10% claims. The synthetic SSE usage block cannot meet this requirement.
- Validate actual prefix ordering at complete production request boundaries and provider cache behavior; current cost results isolate the real helper with a documented simulation policy.
- Integrate B4 Guard evidence and B3 production stage/storage/authorization evidence; the aggregate function itself is exercised here. Run branch-wide gates under the owning agent. This benchmark does not certify unrelated concurrent application changes.

## Provenance

Branch3 HEAD at run: `f68e779370d0a3bc2e11aaa22e56ad7741ce9ac1`; B2 source HEAD: `f68e779370d0a3bc2e11aaa22e56ad7741ce9ac1`. Sibling edits can be uncommitted, so exact file hashes below, not HEAD alone, identify tested code. Raw samples are in [w2-gateway-evidence.json](../../scripts/benchmarks/w2-gateway-evidence.json).

| Source | SHA-256 |
|---|---|
| `server/modules/research-core/ai-sdk-model.adapter.ts` | `de5e58d15fb7f9f0d9e4ff5ff2cb25ed327986fa14b204f5055a2262dbe2027e` |
| `server/modules/research-core/model-stream.ts` | `456350ceb390e6a152a7c3c730860133ab622abc7e16ccb43345dc25b5e062c7` |
| `../b1/server/modules/llm-budget/llm-budget.rules.ts` | `43ff42485c2a4bf47d9a085bdeaa2e505bf10a7f3bb03271eec963c5ae6fc05e` |
| `../b1/server/modules/llm-budget/model-registry.ts` | `7b5f60be8faf0c8ec75cd8380669884eadb07d8e1e5a11fd10ab0fa71a82081f` |
| `../b1/server/modules/llm-budget/prompt-prefix.ts` | `e0d64d50f921799fd1835be611aabc55f87878a0d88855591d8c81b10f3ac886` |
| `server/modules/telemetry/gateway-metrics.ts` | `c65dc53a83060fc66a8231526318b4569fa9e9cb860ebc75d342b263971cd524` |

Architecture impact: benchmark-only scripts/assets; no runtime module, schema, public API or application architecture changes. Existing architecture diagrams remain applicable. This report deliberately distinguishes measured evidence from integration work still owed.

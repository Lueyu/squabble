# Wave 2 gateway latency and token accuracy

Generated from a completed offline run: **2026-12-03T08:55:24.102Z**.

**Verdict:** controlled loopback SSE exposes text before buffered completion plus polling. The fixed text-only corpus passes the ≤10% per-case error gate against an independent offline tokenizer. Two published provider receipts check the original English requests.

## Reproduce and safety boundary

From the repository root:

```powershell
node node_modules/tsx/dist/cli.mjs --tsconfig tsconfig.node.json scripts/benchmarks/w2-gateway-benchmark.cjs
```

Python must have `tiktoken==0.13.0` and its `o200k_base` vocabulary already cached; the oracle disables sockets and fails rather than download missing assets. Runtime dependencies are the checkout's `tsx`, `pg` and actual B2 `js-tiktoken` dependency. No package installation occurs in this harness.

The default database is `postgres://postgres:test-only@127.0.0.1:55450/squabble_w2_bench_test`. Set `BENCHMARK_TEST_DATABASE_URL` to use another explicitly authorized loopback database whose name contains `test`. This run used `squabble_w2_b4_test`. The database must already exist on disposable PG16; the script does not provision or connect to another database. It verifies database identity and server major version, creates a connection-local TEMP table and drops it automatically on disconnect. It performs no application migrations, truncation, or persistent schema changes. Fixture HTTP binds only 127.0.0.1 on an ephemeral port; injected transport rejects every other origin and redirects. No dotenv, credentials, external models, provider traffic, or paid requests are needed.

The script writes `scripts/benchmarks/w2-gateway-evidence.json` and this report. The harness checks its measured source files for changes during the timed run. Missing APIs, DB, reference vocabulary, malformed output and accuracy failures are not skipped. Run with `--poll-ms 250` only for a fast smoke check; that is a different polling scenario and replaces the report. Defaults are the acceptance scenario.

## B1 latency: real adapter, controlled gateway

Uses actual `AiSdkModelAdapter.generate(request, connection)` and `stream(request, connection, signal, observer)`. Both send actual HTTP requests and validate the complete returned Chinese text and final usage. The stream observer must receive nonempty text; empty role frames do not start TTFT. The gateway emits six chunks after 35 ms initial delay, with 15 ms between chunks, and finishes around 125 ms plus scheduler overhead. The old path waits for the same complete response and a real loopback GET at the next 2000 ms polling tick.

This is an adapter/consumer benchmark, **not** the authenticated research controller, durable event replay, React paint, or the previous production UI. Polling is fixed to a request-aligned phase and is intentionally reproducible; random production phase can save up to one polling interval. The consumer clock starts before the SDK call. The adapter starts its TTFT clock at dispatch after acquiring a provider slot, and stops it at the first visible text delta. Buffered adapter TTFT stays NULL; its consumer-visible delay is reported separately. The fixture emits no reasoning or tool events, so its observer declares outputTokenBasis='visible_text'. The reported adapter TPOT uses synthetic completion_tokens=12 and is only timing-plumbing evidence, not measured model throughput. Synthetic usage is never passed to the tokenizer accuracy gate.

5 batches × 4 pairs, alternating A/B and B/A, concurrency 1; two unreported warmups. 42 gateway POST requests verified; 0 failures. Every measurement inserted into real PG16 and then aggregated by (provider, model, mode); no JS p95 substitutes.

| Mode | n | Consumer visible p50 / p95 / p99 ms | Adapter TTFT p50 / p95 / p99 ms | Adapter total p50 / p95 / p99 ms | Synthetic TPOT p50 / p95 / p99 ms | Provider admission p50 / p95 / p99 ms |
|---|---:|---|---|---|---|---|
| poll | 20 | 2009.650 / 2016.012 / 2019.455 | unknown | 136.801 / 152.818 / 172.431 | unknown | unknown |
| sse | 20 | 44.143 / 56.122 / 57.162 | 43.000 / 52.050 / 52.810 | 156.698 / 203.222 / 211.735 | 8.455 / 11.282 / 11.420 | 0.018 / 0.069 / 0.071 |

| Mode | Five batch visible p50 values (ms) | Median batch p50 | Batch p50 range |
|---|---|---:|---|
| poll | 2009.229, 2015.612, 2009.675, 2002.753, 2009.969 | 2009.675 | 2002.753–2015.612 |
| sse | 55.522, 43.973, 44.653, 44.392, 43.864 | 44.392 | 43.864–55.522 |

Limiter: the imposed gateway delays and fixed polling interval dominate. The shared Windows development host is not isolated; sides alternate to reduce drift. Node v24.16.0, 8 logical CPUs, PG version number 160015. Windows load average is unavailable. Small samples support this fixture comparison, not stable production p99/SLO estimates. No throughput or concurrency-capacity claim is made.

## B2 independent token accuracy

Reference: Python `tiktoken 0.13.0`, `o200k_base`. Implementation under test: B2's actual `estimateInputTokens(messages, model)` and `countTextTokens(text, model)`, backed by JS tokenizer. The oracle runs in a separate process, imports no application code, and never receives estimated counts. Its vocabulary SHA-256 is `f406a602251cf270bb965e4396fde1106a8abe16a05f54106837001eca781a2d`. Corpus SHA-256: `5010cdc49d524e249151e2979b3d4745b74bb442b4ccf0b9567de77fb1417efc`.

12 fixed synthetic cases cover Chinese, English, mixed financial ratios, tables, JSON, risk constraints, citations, Unicode, multi-turn history and long repeated documents. No private data. Corpus was frozen before results; no correction factor was fitted. Three registry entries (gpt-4o, gpt-4.1, o3-mini) yield 36 comparisons but share one encoding: they are not 36 independent model families. Raw per-case content-only and chat counts are retained in the evidence asset. Content-only BPE counts are independently checked in addition to chat estimates.

Text-only chat framing follows the public OpenAI Cookbook convention: 3 assistant priming tokens plus 3/message plus encoded role and content. This framing is an explicit **assumption**, not a receipt. The reference implementation is independent; the framing convention is shared. Thus ≤10% proves agreement with this offline convention on this corpus, not all provider serialization. Tool schemas, images, hidden system prompts and reasoning protocols are outside the gate. Two additional English text-only cases use stored provider prompt counts published for requests selecting gpt-4o-mini. The dated notebook reports 36 prompt tokens on its counting request and 18 on its arithmetic request. Production estimates for these two requests are 36 and 18. This verifies the two exact inputs. The mixed financial corpus uses the independent offline reference above. [Immutable notebook and captured API responses](https://github.com/openai/openai-cookbook/blob/1491eaed41a10de0e5256ccf4eeda391ed5940b3/examples/How_to_stream_completions.ipynb)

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

Actual measured sample INSERT round-trip p50 / p95 / p99: **2.276 / 10.003 / 10.604 ms**. These measure TEMP-table writes, not Guard queries. The benchmark executes this SQL on PG16:

```sql
SELECT mode, provider, model, count(*)::int AS n,
      percentile_cont(ARRAY[0.5,0.95,0.99]) WITHIN GROUP (ORDER BY visible_ms) AS visible_ms,
      percentile_cont(ARRAY[0.5,0.95,0.99]) WITHIN GROUP (ORDER BY ttft_ms) AS ttft_ms,
      percentile_cont(ARRAY[0.5,0.95,0.99]) WITHIN GROUP (ORDER BY total_ms) AS total_ms,
      percentile_cont(ARRAY[0.5,0.95,0.99]) WITHIN GROUP (ORDER BY tpot_ms) AS tpot_ms,
      percentile_cont(ARRAY[0.5,0.95,0.99]) WITHIN GROUP (ORDER BY queue_ms) AS queue_ms
      FROM w2_samples GROUP BY mode, provider, model ORDER BY mode;
```

The harness also executes the actual B3 `aggregateGatewayStages` function through Drizzle SQL compilation on a connection-local TEMP `telemetry_spans` relation populated with the measured samples. Both provider/model groups must match the control query's counts and p95 Total/TTFT/TPOT values exactly. Every text-only SSE sample must have positive TPOT; production PG TPOT count must equal the SSE sample count with positive p95. Buffered TPOT remains NULL with zero observed samples. Its measured query round-trip is **6.158 ms** (one observation, not a performance distribution). Compiled production SQL and returned stage values are in the evidence JSON.

This validates the real aggregation function, but not TelemetryService's authorization filters or application persistence/migration path: the synthetic visibility predicate is TRUE. The stream observer supplies actual provider admission time and retry count. Guard and Assemble have zero observed samples in this adapter-only workload. The production query must return the observed admission sample count and p95. The measured adapter timing callback supplies TTFT/TPOT/Total. The telemetry integration suite exercises persistence, authorization and the model-stage denominators on application tables.

## A9 Guard and intermediate model step

The fixture uses 5000 frozen rows and 5 measured rounds per path. It counts actual PostgreSQL statements, including transaction boundaries. The intermediate-step rows cover steps 1–4 of accepted six-step runs. The offline step includes journal operations and the fixture response. Freeze and final acceptance retain their full validation.

| Measured boundary | Samples per version | Before SQL | After SQL | Before p50 / p95 ms | After p50 / p95 ms |
|---|---:|---:|---:|---:|---:|
| Dataset and source check alone | 30 | 5 | 1 | 20.392 / 29.462 | 6.194 / 17.881 |
| chat · All guards in an intermediate model step | 20 | 69 | 16.8 | 209.908 / 344.953 | 92.850 / 242.782 |
| chat · Offline model step including journal and fake response | 20 | 123 | 70.8 | 353.453 / 601.643 | 277.806 / 510.663 |
| workflow · All guards in an intermediate model step | 20 | 72 | 16.35 | 192.916 / 340.371 | 70.713 / 219.949 |
| workflow · Offline model step including journal and fake response | 20 | 126 | 70.35 | 323.690 / 558.352 | 200.485 / 401.341 |

Read the [fixture commands and methodology](../../scripts/fixtures/w2-track4/README.md). Raw samples and version hashes appear in [guard-measurements.json](../../scripts/fixtures/w2-track4/guard-measurements.json) and [full-guard-measurements.json](../../scripts/fixtures/w2-track4/full-guard-measurements.json).

## Scope of the measurements

The browser streaming fixture covers first text while the run is active and cursor replay after disconnect. The latency table above times the loopback adapter observer. The token and cache tables cover the named text-only inputs and the simulated tariff. Production cache retention, real invoices and deployed browser paint require separate observations.

## Provenance

Checkout HEAD at run: `fe69c365e959366c9ebac1152c27c52aa02ee0c2`. File hashes below identify the measured implementations. Raw samples are in [w2-gateway-evidence.json](../../scripts/benchmarks/w2-gateway-evidence.json).

| Source | SHA-256 |
|---|---|
| `server/modules/research-core/ai-sdk-model.adapter.ts` | `745358e267e25847e0de20ee75fdffdab61e4a28a0cb8b4b5ad71f0e851f981f` |
| `server/modules/research-core/model-stream.ts` | `d813992fcc587c6d986d44c13f9681fe1370c50971d50cc6b7d6bc424772def3` |
| `server/modules/llm-budget/llm-budget.rules.ts` | `042cb80e6960fd070f246527ad183c95b8877df89ab059c44d8ed06392ca31a5` |
| `server/modules/llm-budget/model-registry.ts` | `48abfd158d3a899005be69811a6bd68a9faff763e32869503c8aaae43aa764a5` |
| `server/modules/llm-budget/prompt-prefix.ts` | `c9e8ffeb18ceb3548b0b8769fe14e73a9ae392ae0f5ef87c70a101a52ce556bb` |
| `server/modules/telemetry/gateway-metrics.ts` | `7a81dc791f2a32ea58bfe4879875130d84fa52161e1ff355441710c4242a1092` |
| `server/modules/research-core/gateway-resilience.ts` | `0810a17b3d64f59e99e24e093c2b1420f26ad1e6a4658c1a5869051c8fb323bf` |

## Quiet retest window and source identity

This default-parameter retest used the operator-reserved PG16 55450 window with no concurrent full gates. The pre-run connection observed zero other client backends. Effective fsync=off, synchronous_commit=off and max_locks_per_transaction=512 were unchanged across the full Guard A/B run. No configuration was changed. Power-loss durability is outside this measurement.

The Windows host has 8 logical CPUs. A pre-run CPU snapshot was 65%. This is a quiet gate window, not an isolated host or a continuous CPU observation. The component keeps its original sequential before/after order and floor-index quantiles. Full Guard retains five alternating rounds and linear-interpolated quantiles. Gateway retains five batches of four pairs, 2000 ms polling and concurrency one. No samples were removed. Heartbeat and cancellation SQL can vary with scheduling, so total per-step SQL is observed rather than a fixed multiplier. SQL reduction is established by these fixtures; stable production latency or a causal speedup over the older host load is not established.

All database traffic used 127.0.0.1:55450/squabble_w2_b4_test. Models and account simulations remained offline. The default harness used synthetic loops and loopback HTTP only. The three commands in the fixture README completed successfully. No new full gate ran during timing.

Full measured source is the Git archive of fe69c365e959366c9ebac1152c27c52aa02ee0c2. Reproduce its digest with `git archive --format=tar --output=source.tar fe69c365e959366c9ebac1152c27c52aa02ee0c2`, then SHA-256 the tar file. The complete archive SHA-256 is `cd0c4ea3df77c79c0c6c378f583b70ff71a74bca128204ff5468d0d6ebedd548`. The worktree differed only in generated evidence after timing. Individual measured module hashes remain in the Guard and gateway JSON. [Retest provenance](w2-quiet-retest-provenance.json) records source tree identity, full archive hash, all three raw sample file hashes, historical sample hashes and load boundaries. The peripheral audit copy and execution logs are under `D:/stock/.wave2/quiet-retest-fe69c36`.

## Shared-load evidence retained at fe69c36

The tables below are the earlier shared-load results preserved verbatim from fe69c36. That commit stored evidence whose recorded run HEAD is 422ad6962531eb75848e7a388bd40c9e1ca6375d, not fe69c36. Preserve that distinction. Recover the exact earlier raw files with `git show fe69c36:scripts/benchmarks/w2-gateway-evidence.json` and the equivalent paths for both Guard JSON files. Their SHA-256 values are in the provenance asset. These results remain evidence, including the slower after-path p95 values. They were not replaced by a claim that only the fastest run counts.

### Shared-load gateway

| Mode | n | Consumer visible p50 / p95 / p99 ms | Adapter TTFT p50 / p95 / p99 ms | Adapter total p50 / p95 / p99 ms | Synthetic TPOT p50 / p95 / p99 ms | Provider admission p50 / p95 / p99 ms |
|---|---:|---|---|---|---|---|
| poll | 20 | 2014.669 / 2024.800 / 2025.744 | unknown | 144.223 / 168.059 / 188.131 | unknown | unknown |
| sse | 20 | 54.587 / 62.931 / 95.151 | 50.500 / 60.050 / 91.210 | 220.691 / 266.212 / 307.855 | 12.500 / 14.550 / 14.619 | 0.026 / 0.069 / 0.076 |

| Mode | Five batch visible p50 values (ms) | Median batch p50 | Batch p50 range |
|---|---|---:|---|
| poll | 2013.799, 2022.070, 2016.341, 2006.801, 2013.848 | 2013.848 | 2006.801–2022.070 |
| sse | 53.061, 57.361, 54.629, 54.315, 51.033 | 54.315 | 51.033–57.361 |

Limiter: the imposed gateway delays and fixed polling interval dominate. The shared Windows development host is not isolated; sides alternate to reduce drift. Node v24.16.0, 8 logical CPUs, PG version number 160015. Windows load average is unavailable. Small samples support this fixture comparison, not stable production p99/SLO estimates. No throughput or concurrency-capacity claim is made.


### Shared-load Guard

| Measured boundary | Samples per version | Before SQL | After SQL | Before p50 / p95 ms | After p50 / p95 ms |
|---|---:|---:|---:|---:|---:|
| Dataset and source check alone | 30 | 5 | 1 | 42.037 / 62.018 | 18.790 / 31.360 |
| chat · All guards in an intermediate model step | 20 | 69 | 19.2 | 517.196 / 982.175 | 227.516 / 1175.677 |
| chat · Offline model step including journal and fake response | 20 | 123 | 73.2 | 859.870 / 1592.023 | 520.549 / 1841.510 |
| workflow · All guards in an intermediate model step | 20 | 72 | 19.8 | 634.629 / 1385.125 | 251.306 / 2219.482 |
| workflow · Offline model step including journal and fake response | 20 | 126 | 73.8 | 1074.966 / 2148.840 | 569.677 / 2668.074 |

Read the [fixture commands and methodology](../../scripts/fixtures/w2-track4/README.md). Raw samples and version hashes appear in [guard-measurements.json](../../scripts/fixtures/w2-track4/guard-measurements.json) and [full-guard-measurements.json](../../scripts/fixtures/w2-track4/full-guard-measurements.json).

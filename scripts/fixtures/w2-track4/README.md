# Offline Council Guard fixtures

Run from the selected checkout with the already-installed local TypeScript runner:

```powershell
node node_modules/tsx/dist/cli.mjs --tsconfig tsconfig.node.json scripts/fixtures/w2-track4/guard-benchmark.ts scripts/fixtures/w2-track4/guard-measurements.json
```

The fixture accepts only `postgres://postgres:test-only@127.0.0.1:55450/squabble_w2_b4_test` (or an explicit `W2_B4_TEST_DATABASE_URL` with exactly the same host, port and database). It creates a unique schema, installs the existing fresh-install schema, creates synthetic immutable data, and drops that schema in `finally`. It does not load `.env`, call a provider, install a migration, or use a personal database.

`runGuardBenchmark(iterations, rowCount)` is importable for a combined benchmark. Its baseline calls the same production `verifyFrozenCouncilDatasets` function used by both Council runtime adapters. That function reads the actual persisted dataset through `readDataset`, validates actual source authority and hashes all stored rows. The after path calls the production initialized `CouncilRuntimeGuard` and exact-selection SQL. A postgres-js debug hook counts actual statements, including BEGIN/COMMIT; parameters are never recorded. Initialization and fixture setup are outside the measured samples. Raw wall-time samples, query shapes, SQL counts and PostgreSQL version are in the JSON output.

These are component measurements, not complete runtime-step or TTFT measurements. Model resolution, roster checks, custom continuation callbacks, journal operations and transport are excluded from both measured components. Full checks still run at freeze, first descriptor use and acceptance. The JSON also records real revoke/re-enable and resumed-authority rejection, inserted-policy revocation rejection, and immunity to unrelated expired owner policies/datasets.

No guard or step DDL is required. Prompt versions persist in the existing encrypted step request. The span producer/consumer uses `id@semver#` followed by 64 lowercase hexadecimal characters; telemetry column/mapping integration belongs to the gateway tracks.

## Complete production Guard path

```powershell
node node_modules/tsx/dist/cli.mjs --tsconfig tsconfig.node.json scripts/fixtures/w2-track4/full-guard-benchmark.ts scripts/fixtures/w2-track4/full-guard-measurements.json
```

Prerequisites: run in b4 with the existing local dependencies and the actual `f68e779` Git object present. The loader reads that object's Council adapter and runtime service, compiles their TypeScript using the installed esbuild, and redirects only the adapter's import to the matching historical runtime module. It never fetches history. Two uniquely named temporary compiled modules are removed in `finally`; no generated baseline source is a deliverable. Baseline/current source SHA-256 values and commit IDs are recorded in the JSON.

The benchmark drives real six-step controlled loops through both chat and workflow production adapters. Real PostgreSQL-backed model settings/decryption, capability lookup, tool/session checks, source/dataset checks, budget reservations/settlement and journal operations execute on both sides. Only the provider adapter is offline (both generate and stream entrypoints): five deterministic unknown-tool feedback responses followed by a final response; no valid tool is dispatched. The sample is a non-team/non-roster fixture with one selected 5,000-row dataset, not a claim about every team/roster configuration. Independent sessions/runs use the same owner, model connection, capability and immutable source. The continuation callback calls the actual `CouncilWorkflowExecutor.active` production method (its non-team owner/session revision/status branch is unchanged from f68e779).

Five rounds alternate A/B and B/A after one excluded warmup loop per path/version. Samples cover intermediate model steps 1–4. Actual Guard calls are instrumented at the production `ResearchRuntimeService.guard` entry/exit, so journal reads, `shouldContinue`, and Council verification SQL inside each call are counted. `journal.beginStep` identifies the actual step and its preceding guard; per-step Guard totals use the union of observed intervals and driver SQL indices, with AsyncLocalStorage attributing SQL to its Guard or heartbeat owner. Concurrent non-Guard SQL is excluded, overlapping Guard SQL is counted once, and the original 20-second heartbeat remains enabled. There is no assumed multiplier. Initial and final deep checks remain in `runs[].allGuards` but are not presented as warmed normal guards. Any rejection, wrong model-call count, or non-accepted run aborts instead of becoming a fast latency sample. SQL counts use postgres-js debug boundaries and include BEGIN/COMMIT. Timing quantiles use linear interpolation, consistent with `percentile_cont`.

## JSON interface for the parent report generator

The original component row remains in `guard-measurements.json`, unchanged:

- `before.sqlPerGuard`, `after.sqlPerGuard`: statements per **dataset/source component invocation** (the existing 5 → 1 row).
- `before.p95Ms`, `after.p95Ms`, `before.wallMs`, `after.wallMs`: component latency p95 and total measured wall time.
- `before.samplesMs`, `after.samplesMs`, and `*.queryShapes`: raw timing and counted SQL shapes.

The complete measurements are in `full-guard-measurements.json`. Select `summary[]` by `path` (`chat` or `workflow`), then `versions[]` by `version` (`f68e779` or `b4`):

- `normalGuardInvocation.sqlPerSample`, `.p95Ms`: **one whole non-overlapping foreground normal Guard call**, including its production journal and continuation path. Each isolated sample asserts complete SQL ownership; overlapping calls remain in the step-level totals and raw trace.
- `normalModelStepGuards.sqlPerSample`, `.p95Ms`: **all observed Guard calls belonging to one intermediate model step**. This is the A9 per-step Guard metric.
- `offlineLoopStep.sqlPerSample`, `.p95Ms`: the **whole offline loop-step boundary**, from its first guard to the next step's first guard; includes non-Guard journal/budget/receipt work and the immediate offline provider response. It is neither Guard-only time nor real-provider TTFT.
- Each metric includes `samples`, `totalSql`, `totalWallMs`, `p50Ms`, `minMs`, `maxMs`, and `raw[]` (`sql`, `ms`).
- `observedGuardCallsPerStep`, `roundGuardP95Ms`: observed call counts and round-level p95 values for repeatability/noise assessment.
- `runs[].normalSteps[]`: step IDs/indexes, actual call counts and individual Guard samples; `runs[].allGuards` retains cold/acceptance phases; `runs[].guardQueryShapes` shows counted SQL without parameters.
- `baseline`, `after`, `environment`, `methodology`, `unitDefinitions`: source identities, PG/Node versions, fixture configuration, boundaries and exclusions.

The report generator belongs to the parent; these files provide reproducible inputs and explicit units rather than a generated overall performance report. Local wall times are load-sensitive; do not extrapolate this offline fixture to paid-provider latency.

## Legacy and parallel-authority regressions

```powershell
node node_modules/tsx/dist/cli.mjs --tsconfig tsconfig.node.json --test --test-concurrency=1 server/modules/research-runtime/legacy-prompt-and-guard.integration.spec.ts server/modules/council/council-parallel-guard.integration.spec.ts
```

The legacy fixture first creates real encrypted initial/step requests by running f68e779, then consumes the persisted pre-W2 shapes with b4. It asserts unchanged historical request hashes/ciphertexts, no invented stamps, offline settlement of an already-received reservation, and no new model dispatch/publication callback after source revoke/re-enable. An unstamped old Council run requires a newly authorized run; it is never rebased to current authority. Offline-only receipt replay has every new dispatch/tool/approval port explicitly disabled. The parallel fixture pauses one real workflow model intent while its sibling completes and advances shared progress, then verifies that the selected task still completes under its own frozen authority.

After streaming integration, `prefixPackingVersion: 'static-first@1'` selects B1's stable-system-first packing for new Council requests. The earlier b4 `promptPrefixVersion: 1` remains a read-compatible alias on saved requests; it is no longer produced. Requests already saved without either packing version retain their original frozen-first layout, including previously stamped b4 requests. The B3 model-step producer emits one span using the persisted request stamp; unstamped requests retain a null span stamp. Workflow review templates use 1.1.0 for B3's supplied schema contracts; work templates advance to 1.2.0 for its compact instructions and summary wording.

Legacy receipt regressions cover the original three-field usage shape, cache-read/reasoning extensions, and cache-write extensions. They use real encrypted f68e779 request/response persistence and PostgreSQL reservation-time rates; cached input retains its discounted rate and an unavailable cache-write tariff keeps cost null.

## PostgreSQL durability settings

Each full benchmark run records effective `environment.postgresSettings.fsync` , `environment.postgresSettings.synchronous_commit`, and `environment.postgresSettings.max_locks_per_transaction` from its actual fixture connection before warmup, then verifies the same settings after all timed A/B loops. Both production versions share that connection. The fixture never changes these settings and retains real SQL, BEGIN/COMMIT, and complete transactions. This round uses the user-controlled disposable PG16 container with fsync disabled and synchronous_commit already off; the JSON records measured values rather than assuming them. This A/B does not test power-loss durability. Earlier measurement JSON remains historical evidence and is not retroactively stamped with today's settings.

## Final combined gateway evidence in Track 4

After both Guard JSON files have been regenerated in the user-scheduled benchmark window, run the combined generator with the explicitly authorized Track 4 database (do not use its default benchmark database):

```powershell
$env:BENCHMARK_TEST_DATABASE_URL = 'postgres://postgres:test-only@127.0.0.1:55450/squabble_w2_b4_test'
node node_modules/tsx/dist/cli.mjs --tsconfig tsconfig.node.json scripts/benchmarks/w2-gateway-benchmark.cjs
```

Keep the default pairs/poll interval for final evidence. Full gates and performance runs are scheduled by the integration owner.

The integrated full fixture also observes B3's independent cancellation timer: actual `journal.read` and production continuation calls outside `ResearchRuntimeService.guard` are included in the per-step SQL/interval unions, with separate `cancellationPollReads` / `cancellationContinuations` counts in normal-step samples. Foreground single-Guard invocation samples remain a separate unit. Baseline resolver compatibility removes only B1's later packing metadata before creating historical requests; it preserves real settings/decryption SQL and the original f68e779 production functions.

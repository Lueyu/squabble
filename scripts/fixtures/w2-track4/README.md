# Offline Council guard component fixture

Run from the selected checkout with the already-installed local TypeScript runner:

```powershell
node node_modules/tsx/dist/cli.mjs --tsconfig tsconfig.node.json scripts/fixtures/w2-track4/guard-benchmark.ts scripts/fixtures/w2-track4/guard-measurements.json
```

The fixture accepts only `postgres://postgres:test-only@127.0.0.1:55450/squabble_w2_b4_test` (or an explicit `W2_B4_TEST_DATABASE_URL` with exactly the same host, port and database). It creates a unique schema, installs the existing fresh-install schema, creates synthetic immutable data, and drops that schema in `finally`. It does not load `.env`, call a provider, install a migration, or use a personal database.

`runGuardBenchmark(iterations, rowCount)` is importable for a combined benchmark. Its baseline calls the same production `verifyFrozenCouncilDatasets` function used by both Council runtime adapters. That function reads the actual persisted dataset through `readDataset`, validates actual source authority and hashes all stored rows. The after path calls the production initialized `CouncilRuntimeGuard` and exact-selection SQL. A postgres-js debug hook counts actual statements, including BEGIN/COMMIT; parameters are never recorded. Initialization and fixture setup are outside the measured samples. Raw wall-time samples, query shapes, SQL counts and PostgreSQL version are in the JSON output.

These are component measurements, not complete runtime-step or TTFT measurements. Model resolution, roster checks, custom continuation callbacks, journal operations and transport are excluded from both measured components. Full checks still run at freeze, first descriptor use and acceptance. The JSON also records real revoke/re-enable and resumed-authority rejection, inserted-policy revocation rejection, and immunity to unrelated expired owner policies/datasets.

No guard or step DDL is required. Prompt versions persist in the existing encrypted step request. The span producer/consumer uses `id@semver#` followed by 64 lowercase hexadecimal characters; telemetry column/mapping integration belongs to the gateway tracks.

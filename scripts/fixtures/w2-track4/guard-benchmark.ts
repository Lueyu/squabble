import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { sql } from 'drizzle-orm';
import { CouncilRuntimeGuard, readCouncilGuardSnapshot, selectCouncilGuardDependencies } from '../../../server/modules/council/council-runtime-guard';
import { verifyFrozenCouncilDatasets } from '../../../server/modules/council/council-tool-runtime.service';
import { DataDatasetService } from '../../../server/modules/data-library/data-dataset.service';
import { canonicalHash } from '../../../server/common/agent-contract';
import type { RuntimeFrozenInputSnapshot } from '../../../shared/research-runtime.interface';

/** Exact allowlist; never falls back to DATABASE_URL or reads a local .env. */
export async function runGuardBenchmark(iterations = 30, rowCount = 5000) {
  const url = process.env.W2_B4_TEST_DATABASE_URL ?? 'postgres://postgres:test-only@127.0.0.1:55450/squabble_w2_b4_test';
  const target = new URL(url);
  assert.ok(['postgres:', 'postgresql:'].includes(target.protocol) && target.hostname === '127.0.0.1'
    && target.port === '55450' && target.pathname === '/squabble_w2_b4_test', 'Only the Track 4 disposable PG database is allowed');
  assert.ok(Number.isSafeInteger(iterations) && iterations > 0 && iterations <= 1000);
  assert.ok(Number.isSafeInteger(rowCount) && rowCount > 0 && rowCount <= 100000);
  const namespace = `w2_b4_${randomUUID().replaceAll('-', '')}`;
  const admin = postgres(url, { max: 1, onnotice: () => {} });
  const statements: string[] = [];
  const client = postgres(url, { max: 1, onnotice: () => {}, connection: { search_path: namespace },
    debug(_connection, query) { statements.push(query); } });
  const db = drizzle(client);
  await admin.unsafe(`CREATE SCHEMA ${namespace}`);
  try {
    await client.unsafe(readFileSync('scripts/db/01_schema.sql', 'utf8'));
    const owner = randomUUID(), sourceId = randomUUID(), versionId = randomUUID(), sessionId = randomUUID();
    const contentHash = 'a'.repeat(64);
    await client`INSERT INTO users(id,username,password_hash) VALUES(${owner},${owner.slice(0, 20)},'fixture')`;
    await client`INSERT INTO data_library_sources(id,owner,kind,title,format) VALUES(${sourceId},${owner},'page','Fixture','text')`;
    await client`INSERT INTO data_library_versions(id,owner,source_id,version,content_hash,raw_content,extracted_text,sections,byte_length,extraction_state)
      VALUES(${versionId},${owner},${sourceId},1,${contentHash},'fixture','fixture','[]',7,'complete')`;
    const reference = { sourceId, sourceVersionId: versionId, contentHash };
    const now = new Date().toISOString();
    const dataset = await new DataDatasetService(db).create(owner, {
      metadata: { sourceVersion: reference, dependencies: [], schema: { value: 'decimal' }, schemaVersion: '1',
        provider: 'offline-fixture', operation: 'guard-benchmark', parameterVersion: '1',
        timing: { observedAt: now, fetchedAt: now, dataAsOf: null, marketDate: null, reportPeriod: null,
          announcedAt: null, availableAt: null, availableAtBasis: null, datePrecision: 'instant' },
        coverage: { status: 'complete', rowCount, expectedRowCount: rowCount, from: null, to: null, missing: [], delayed: false },
        adjustment: 'unknown', corporateActionsVersionId: null, dataClasses: ['private_material'],
        license: { termsRef: null, permittedUses: ['research'], retentionUntil: null } },
      rows: Array.from({ length: rowCount }, (_, index) => ({ value: String(index), note: 'offline immutable financial row' })),
    });
    await client`INSERT INTO council_sessions(id,owner,ticker,profile_version,profile_snapshot,status,checkpoint)
      VALUES(${sessionId},${owner},'AAPL',1,'{}','running','{"cycleId":"fixture","nextTurn":0}')`;
    const payload = { holdings: [], cash: [], sourcePayloads: [], context: {} };
    const frozen: RuntimeFrozenInputSnapshot = { version: 1, datasetVersionIds: [dataset.id],
      datasets: [{ datasetVersionId: dataset.id, contentHash: dataset.contentHash }], payload, payloadHash: canonicalHash(payload) };
    const selection = await selectCouncilGuardDependencies(db, owner, { ids: [sourceId,versionId,dataset.id], sessionId, defaultModelSettings: false, model: 'fixture', configHash: '' });
    const baseline = await readCouncilGuardSnapshot(db, owner, selection);
    // Expiration of another source/dataset belonging to this same owner must be irrelevant.
    await client`INSERT INTO research_source_policies(owner,source_version_id,data_classes,permitted_uses,retention_until)
      VALUES(${owner},${randomUUID()},'["private_material"]','["research"]',now()-interval '1 day')`;
    const unrelated = { ...dataset, id: randomUUID(), contentHash: 'b'.repeat(64), license: { ...dataset.license, retentionUntil: '2000-01-01T00:00:00Z' } };
    await client`INSERT INTO research_dataset_versions(id,owner,source_id,source_version_id,content_hash,metadata,rows,status)
      VALUES(${unrelated.id},${owner},${sourceId},${versionId},${unrelated.contentHash},${JSON.stringify(unrelated)}::jsonb,'[]','active')`;
    const deep = () => verifyFrozenCouncilDatasets(db, owner, frozen);
    const guard = new CouncilRuntimeGuard(() => readCouncilGuardSnapshot(db, owner, selection), deep, Date.now() + 600000, baseline);
    await guard.verify();
    const measure = async (operation: () => Promise<void>) => {
      statements.length = 0;
      const samples: number[] = [];
      for (let index = 0; index < iterations; index++) {
        const start = performance.now(); await operation(); samples.push(performance.now() - start);
      }
      const sorted = [...samples].sort((a, b) => a - b);
      return { iterations, totalSqlStatements: statements.length, sqlPerGuard: statements.length / iterations,
        wallMs: samples.reduce((sum, value) => sum + value, 0), p50Ms: sorted[Math.floor((sorted.length - 1) * 0.5)],
        p95Ms: sorted[Math.floor((sorted.length - 1) * 0.95)], samplesMs: samples,
        queryShapes: [...new Set(statements)] };
    };
    // Baseline is the actual old full-depth dataset/source guard, not a simulated SELECT or hand estimate.
    const before = await measure(deep);
    const after = await measure(() => guard.verify());
    assert.equal(after.sqlPerGuard, 1);
    await db.execute(sql`UPDATE data_library_sources SET enabled=false,revision=revision+1 WHERE id=${sourceId}::uuid`);
    await db.execute(sql`UPDATE data_library_sources SET enabled=true,revision=revision+1 WHERE id=${sourceId}::uuid`);
    await assert.rejects(guard.verify(), /RUNTIME_SOURCE_OR_SCOPE_CHANGED/);
    const resumed = new CouncilRuntimeGuard(() => readCouncilGuardSnapshot(db, owner, selection), deep, Date.now() + 600000, baseline);
    await assert.rejects(resumed.verify(), /RUNTIME_SOURCE_OR_SCOPE_CHANGED/);
    const fresh = await readCouncilGuardSnapshot(db, owner, selection);
    const policyGuard = new CouncilRuntimeGuard(() => readCouncilGuardSnapshot(db, owner, selection), deep, Date.now() + 600000, fresh);
    await policyGuard.verify();
    await db.execute(sql`INSERT INTO research_source_policies(owner,source_version_id,data_classes,permitted_uses,revoked_at)
      VALUES(${owner},${versionId}::uuid,'["private_material"]','["research"]',now())`);
    await assert.rejects(policyGuard.verify(), /SOURCE_REVOKED/);
    return { scope: 'shared production dataset/source guard component; excludes model/roster/journal/transport overhead',
      sqlCounting: 'postgres-js debug hook, including BEGIN/COMMIT and driver setup statements; parameters excluded',
      postgresVersion: String((await client`SHOW server_version`)[0].server_version), datasetRows: rowCount,
      before, after, revocationReenableRejected: true, resumedOldAuthorityRejected: true, insertedRevocationPolicyRejected: true, unrelatedOwnerExpirationIgnored: true };
  } finally {
    await client.end();
    await admin.unsafe(`DROP SCHEMA ${namespace} CASCADE`);
    await admin.end();
  }
}

if (require.main === module) {
  runGuardBenchmark().then(result => {
    const output = JSON.stringify(result, null, 2);
    if (process.argv[2]) writeFileSync(process.argv[2], output + '\n');
    process.stdout.write(output + '\n');
  }).catch(error => { process.stderr.write(String(error.stack ?? error) + '\n'); process.exitCode = 1; });
}

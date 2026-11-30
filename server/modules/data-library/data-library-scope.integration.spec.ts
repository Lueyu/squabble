/**
 * Library search within an authorization scope (KNOWN_ISSUES D3).
 *
 * The bug: search joined only each source's `latestVersionId` and filtered the
 * granted versions afterwards, so a team member authorized to read an older
 * version could not retrieve it once the source was re-synced. The post-filter
 * also ran after `LIMIT`, which made `truncated` describe the wrong set.
 *
 * These cases pin the scope down inside the query: exact versions, a data
 * cutoff, and the "latest only" team path.
 */
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { DataLibraryService } from './data-library.service';

const databaseUrl = process.env.DATA_LIBRARY_TEST_DATABASE_URL ?? process.env.RESEARCH_TEST_DATABASE_URL;

test('an authorized older version stays searchable after a re-sync', { skip: !databaseUrl }, async () => {
  const namespace = `library_scope_${randomUUID().replaceAll('-', '')}`;
  const admin = postgres(databaseUrl!, { max: 1, onnotice: () => {} });
  const client = postgres(databaseUrl!, { max: 3, onnotice: () => {}, connection: { search_path: namespace } });
  const owner = randomUUID();
  try {
    await admin.unsafe(`CREATE SCHEMA ${namespace}`);
    await client.unsafe(readFileSync('scripts/db/50_data_library.sql', 'utf8'));
    await client.unsafe(readFileSync('scripts/db/51_browser_sources.sql', 'utf8'));
    const service = new DataLibraryService(drizzle(client));

    // First version mentions the metric a reader will later ask about.
    const page = await service.create(owner, { kind: 'page', title: '年度报告', text: '经营现金流同比改善，资本开支下降。' });
    const firstVersionId = page.latestVersionId!;

    // A re-sync creates a newer version whose text no longer mentions it.
    await service.update(owner, page.id, { text: '公司公告：董事会换届。' });
    const detail = await service.detail(owner, page.id);
    assert.notEqual(detail.source.latestVersionId, firstVersionId, 'the re-sync must create a new current version');

    // Unscoped search follows the current version, as before.
    const current = await service.search(owner, { query: '现金流' });
    assert.equal(current.items.length, 0, 'the current version no longer mentions the metric');

    // A grant pinned to the older version still finds it.
    const scoped = await service.search(owner, { query: '现金流' }, {
      scope: { versionIds: [firstVersionId] },
    });
    assert.equal(scoped.items.length, 1, 'the authorized older version must remain reachable');
    assert.equal(scoped.items[0].versionId, firstVersionId);

    // An empty authorization set means "nothing granted", never "unrestricted".
    const none = await service.search(owner, { query: '现金流' }, { scope: { versionIds: [] } });
    assert.equal(none.items.length, 0);

    // A version outside the grant is not reachable even when it matches.
    const latestVersionId = detail.source.latestVersionId!;
    const outside = await service.search(owner, { query: '现金流' }, {
      scope: { versionIds: [latestVersionId] },
    });
    assert.equal(outside.items.length, 0, 'scope must not fall back to other versions');
  } finally {
    await client.end();
    await admin.unsafe(`DROP SCHEMA IF EXISTS ${namespace} CASCADE`);
    await admin.end();
  }
});

test('a data cutoff excludes versions observed after the team snapshot', { skip: !databaseUrl }, async () => {
  const namespace = `library_cutoff_${randomUUID().replaceAll('-', '')}`;
  const admin = postgres(databaseUrl!, { max: 1, onnotice: () => {} });
  const client = postgres(databaseUrl!, { max: 3, onnotice: () => {}, connection: { search_path: namespace } });
  const owner = randomUUID();
  try {
    await admin.unsafe(`CREATE SCHEMA ${namespace}`);
    await client.unsafe(readFileSync('scripts/db/50_data_library.sql', 'utf8'));
    await client.unsafe(readFileSync('scripts/db/51_browser_sources.sql', 'utf8'));
    const service = new DataLibraryService(drizzle(client));

    const page = await service.create(owner, { kind: 'page', title: '中期报告', text: '毛利率提升，现金流稳定。' });
    const versionId = page.latestVersionId!;
    const version = await service.version(owner, page.id, versionId);

    // A cutoff before the observation must exclude it; one after must include it.
    const before = new Date(Date.parse(version.observedAt) - 60_000);
    const after = new Date(Date.parse(version.observedAt) + 60_000);
    const excluded = await service.search(owner, { query: '毛利率' }, {
      scope: { versionIds: [versionId], observedThrough: before },
    });
    assert.equal(excluded.items.length, 0, 'a version observed after the cutoff is not authorized');

    const included = await service.search(owner, { query: '毛利率' }, {
      scope: { versionIds: [versionId], observedThrough: after },
    });
    assert.equal(included.items.length, 1, 'a version observed before the cutoff is authorized');
  } finally {
    await client.end();
    await admin.unsafe(`DROP SCHEMA IF EXISTS ${namespace} CASCADE`);
    await admin.end();
  }
});

test('limit and truncated describe the authorized set, not a post-filtered subset', { skip: !databaseUrl }, async () => {
  const namespace = `library_limit_${randomUUID().replaceAll('-', '')}`;
  const admin = postgres(databaseUrl!, { max: 1, onnotice: () => {} });
  const client = postgres(databaseUrl!, { max: 3, onnotice: () => {}, connection: { search_path: namespace } });
  const owner = randomUUID();
  try {
    await admin.unsafe(`CREATE SCHEMA ${namespace}`);
    await client.unsafe(readFileSync('scripts/db/50_data_library.sql', 'utf8'));
    await client.unsafe(readFileSync('scripts/db/51_browser_sources.sql', 'utf8'));
    const service = new DataLibraryService(drizzle(client));

    // Three sources mention the term; only the first two are granted.
    const first = await service.create(owner, { kind: 'page', title: '甲', text: '库存周转天数下降。' });
    const second = await service.create(owner, { kind: 'page', title: '乙', text: '库存周转天数改善。' });
    await service.create(owner, { kind: 'page', title: '丙', text: '库存周转天数上升。' });
    const granted = [first.latestVersionId!, second.latestVersionId!];

    // A limit of 1 over a 2-item grant reports truncation for the grant, and
    // never returns the ungranted third document to fill the page.
    const one = await service.search(owner, { query: '库存周转天数', limit: 1 }, { scope: { versionIds: granted } });
    assert.equal(one.items.length, 1);
    assert.equal(one.truncated, true, 'truncated counts the authorized matches');
    assert.ok(granted.includes(one.items[0].versionId));

    const all = await service.search(owner, { query: '库存周转天数', limit: 10 }, { scope: { versionIds: granted } });
    assert.equal(all.items.length, 2);
    assert.equal(all.truncated, false);
  } finally {
    await client.end();
    await admin.unsafe(`DROP SCHEMA IF EXISTS ${namespace} CASCADE`);
    await admin.end();
  }
});

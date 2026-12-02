import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EventEmitter } from 'node:events';
import { ResearchConversationsController } from './simple-council.controller';
import { NEED_LOGIN_KEY } from '../../common/platform/need-login.decorator';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { CouncilStreamService, streamCursor } from './council-stream.service';

test('cursor accepts exact bigint strings and rejects ambiguous, oversized or injected input', () => {
  assert.equal(streamCursor(undefined), '0'); assert.equal(streamCursor('123456789012345678'), '123456789012345678');
  for (const value of ['-1', '01', '1.2', '1e3', '1;drop table', ['1'], '9'.repeat(19)]) assert.throws(() => streamCursor(value));
});
test('durable stream serializes concurrent commits, resumes exactly once, isolates owner/revision/deletion and batches writes', async () => {
  const url = process.env.COUNCIL_TEST_DATABASE_URL;
  assert.ok(url && new URL(url).pathname.includes('test'), 'A disposable Council test database is required');
  const namespace = `w2_stream_${randomUUID().replaceAll('-', '')}`;
  const admin = postgres(url, { max: 1, connect_timeout: 3, onnotice: () => {} });
  const client = postgres(url, { max: 8, connect_timeout: 3, onnotice: () => {}, connection: { search_path: namespace } });
  try {
    await admin.unsafe(`create schema ${namespace}`);
    await client.unsafe(readFileSync('scripts/db/01_schema.sql', 'utf8'));
    const id = randomUUID(), owner = 'stream-fixture-owner';
    await client`insert into council_sessions(id,owner,profile_version,profile_snapshot,ticker,status)
      values(${id},${owner},1,'{}','TEST','running')`;
    const stream = new CouncilStreamService(drizzle(client));
    await Promise.all(Array.from({ length: 24 }, (_, index) => stream.append(owner, id, 1, 'progress', { index })));
    const initial = await stream.read(owner, id, '0');
    assert.deepEqual(initial.map(row => row.seq), Array.from({ length: 24 }, (_, index) => String(index + 1)));
    assert.deepEqual((await stream.read(owner, id, '20')).map(row => row.seq), ['21', '22', '23', '24']);
    await assert.rejects(stream.read('other-owner', id, '0'));
    await assert.rejects(stream.read(owner, id, '999999'), /STREAM_CURSOR_AHEAD/u);
    const observer = stream.observer(owner, id, 1, 'member');
    await observer.onText!('{"content":"first');
    assert.equal((await stream.read(owner, id, '24')).length, 1, 'first visible text is immediately durable');
    for (let index = 0; index < 10; index++) await observer.onText!('x');
    await observer.onText!('"}'); await observer.flush!();
    const deltas = await stream.read(owner, id, '24');
    assert.ok(deltas.length < 12, 'subsequent token fragments are batched');
    assert.equal(deltas.map(row => (row.payload as {text: string}).text).join(''), 'first' + 'x'.repeat(10));
    const writes: string[] = [];
    const response = Object.assign(new EventEmitter(), { setHeader() {}, flushHeaders() {},
      write(text: string) { writes.push(text); return true; }, end() {} });
    let reads = 0;
    const conversations = { assertStreamVisible: async (requester: string) => { assert.equal(requester, owner); },
      get: async () => { reads++; return { id, revision: 1, status: 'completed', messages: [], reports: [] }; } };
    const controller = new ResearchConversationsController(conversations as never, drizzle(client));
    assert.equal(Reflect.getMetadata(NEED_LOGIN_KEY, controller.events), true, 'SSE route uses normal login guard');
    await controller.events({ headers: { 'last-event-id': '24' }, userContext: { userId: owner } } as never, response as never, id);
    assert.ok(writes.some(text => text.includes('id: 25\n')), 'reconnect returns only events after cursor');
    assert.ok(!writes.some(text => /^id: 24\n/u.test(text)));
    assert.ok(reads > 0, 'endpoint only reads existing state, with no dispatch capability');
    const denied = new ResearchConversationsController({ assertStreamVisible: async () => { throw new Error('denied'); } } as never, drizzle(client));
    await assert.rejects(denied.events({ headers: {}, userContext: { userId: 'other-owner' } } as never, response as never, id), /denied/u);
    await client`update council_sessions set revision=2 where id=${id}`;
    assert.equal((await stream.read(owner, id, '0')).length, 0, 'old revision previews never replay');
    await assert.rejects(stream.append(owner, id, 1, 'text_delta', { text: 'late' }), /STREAM_SCOPE_CHANGED/u);
    await stream.append(owner, id, 2, 'progress', { status: 'running' });
    assert.equal((await stream.read(owner, id, '0'))[0].seq, String(25 + deltas.length));
    const cadence = stream.observer(owner, id, 2, 'member-cadence');
    await cadence.onText!('{"content":"immediate');
    await cadence.onText!('timer-flush');
    // The timer admits the write after 75ms; PostgreSQL commit latency is independent under parallel test load.
    const deadline = performance.now() + 2000;
    let timed = await stream.read(owner, id, String(25 + deltas.length));
    while (timed.length < 2 && performance.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 20));
      timed = await stream.read(owner, id, String(25 + deltas.length));
    }
    assert.equal(timed.map(row => (row.payload as {text: string}).text).join(''), 'immediatetimer-flush', 'timer flushes even while upstream is silent');
    await cadence.flush!();
    const blocked = stream.observer(owner, id, 2, 'blocked', async () => { throw new Error('SOURCE_REVOKED'); });
    await assert.rejects(blocked.onText!('{"content":"must never appear'), /SOURCE_REVOKED/u);
    assert.ok(!(await stream.read(owner, id, '0')).some(row => JSON.stringify(row.payload).includes('must never appear')));
    await client`update council_sessions set deleted_at=now() where id=${id}`;
    await assert.rejects(stream.read(owner, id, '0'));
  } finally {
    await client.end({ timeout: 1 });
    await admin.unsafe(`drop schema if exists ${namespace} cascade`);
    await admin.end({ timeout: 1 });
  }
});

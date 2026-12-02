import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { ConflictException } from '@nestjs/common';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { CouncilStreamService } from './council-stream.service';
import { ResearchConversationsController } from './simple-council.controller';

const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(predicate: () => boolean) { const end = performance.now() + 4000;
  while (!predicate() && performance.now() < end) await pause(5);
  assert.ok(predicate(), 'fixture condition timed out');
}
function output() {
  const writes: string[] = [];
  const response = Object.assign(new EventEmitter(), { destroyed: false, ended: false,
    setHeader() {}, flushHeaders() {}, write(value: string) { writes.push(value); return true; },
    end() { response.ended = true; }, destroy() { response.destroyed = true; response.emit('close'); } });
  return { response, writes };
}
const view = (id: string, status = 'running', messages: unknown[] = []) => ({ id, revision: 1, status, messages, reports: [] });

test('SSE event-first delivery, light idle reads, revocation and canonical compensation', async t => {
  const url = process.env.COUNCIL_TEST_DATABASE_URL;
  assert.ok(url && new URL(url).pathname.includes('test'), 'A disposable Council test database is required');
  const namespace = `stream_delivery_${randomUUID().replaceAll('-', '')}`;
  const admin = postgres(url, { max: 1, onnotice: () => {} });
  const client = postgres(url, { max: 5, onnotice: () => {}, connection: { search_path: namespace } });
  try {
    await admin.unsafe(`create schema ${namespace}`);
    await client.unsafe(readFileSync('scripts/db/01_schema.sql', 'utf8'));
    const db = drizzle(client), journal = new CouncilStreamService(db), owner = 'delivery-owner';
    const create = async () => { const id = randomUUID();
      await client`insert into council_sessions(id,owner,profile_version,profile_snapshot,ticker,status) values(${id},${owner},1,'{}','TEST','running')`; return id; };
    const request = (cursor = '0') => ({ headers: { 'last-event-id': cursor }, userContext: { userId: owner } });

    await t.test('available text is written before a blocked full hydrate', async () => {
      const id = await create(), order: string[] = [];
      await journal.append(owner, id, 1, 'text_delta', { streamId: 'first', memberId: 'member', text: 'first text', provisional: true });
      let release: () => void;
      const hold = new Promise<void>(resolve => { release = resolve; });
      const { response, writes } = output();
      const write = response.write;
      response.write = value => { if (value.includes('event: text_delta')) order.push('text'); return write(value); };
      const controller = new ResearchConversationsController({ assertStreamVisible: async () => {}, get: async () => { order.push('hydrate'); await hold; return view(id, 'completed'); } } as never, db);
      const work = controller.events(request() as never, response as never, id);
      await until(() => order.includes('hydrate'));
      assert.deepEqual(order, ['text', 'hydrate']); assert.ok(writes[0].includes('first text'));
      release(); await work;
    });

    await t.test('text-only batches do not rehydrate and idle heartbeats do not repeat full authorization', async () => {
      const id = await create(); let hydrates = 0, fences = 0, revoked = false;
      const { response, writes } = output();
      const controller = new ResearchConversationsController({ assertStreamVisible: async () => { fences++; if (revoked) throw new ConflictException('SOURCE_REVOKED'); },
        get: async () => { hydrates++; return view(id); } } as never, db);
      const work = controller.events(request() as never, response as never, id);
      await until(() => hydrates === 1); const idleFences = fences;
      await pause(1600); assert.equal(hydrates, 1); assert.equal(fences, idleFences);
      assert.ok(writes.some(value => value === ': heartbeat\n\n'));
      await journal.append(owner, id, 1, 'text_delta', { streamId: 'text', text: 'allowed', provisional: true });
      await until(() => writes.some(value => value.includes('allowed'))); assert.equal(hydrates, 1);
      revoked = true;
      await journal.append(owner, id, 1, 'text_delta', { streamId: 'text', text: 'MUST_NOT_LEAK', provisional: true });
      await work;
      assert.ok(!writes.some(value => value.includes('MUST_NOT_LEAK')));
      assert.ok(writes.some(value => value.includes('event: unavailable'))); assert.equal(hydrates, 1);
    });

    await t.test('terminal state without an event refreshes the canonical snapshot and closes', async () => {
      const id = await create(); let hydrates = 0;
      const { response, writes } = output();
      const controller = new ResearchConversationsController({ assertStreamVisible: async () => {}, get: async () => {
        hydrates++; const [row] = await client`select status from council_sessions where id=${id}`;
        return view(id, row.status, row.status === 'completed' ? [{ content: 'canonical final' }] : []);
      } } as never, db);
      const work = controller.events(request() as never, response as never, id);
      await until(() => hydrates === 1);
      await client`update council_sessions set status='completed',updated_at=now() where id=${id}`;
      await work;
      assert.equal(hydrates, 2); assert.equal(writes.filter(value => value.includes('canonical final')).length, 1); assert.equal(response.ended, true);
    });

    await t.test('terminal buffers drain all batches before one canonical hydrate', async () => {
      const id = await create(); let hydrates = 0;
      await client`insert into council_stream_events(session_id,seq,owner,revision,event_type,payload)
        select ${id}::uuid,n,${owner},1,'text_delta','{"text":"fragment"}'::jsonb from generate_series(1,401) n`;
      await client`update council_sessions set status='completed' where id=${id}`;
      const { response, writes } = output();
      const controller = new ResearchConversationsController({ assertStreamVisible: async () => {}, get: async () => { hydrates++; return view(id, 'completed'); } } as never, db);
      await controller.events(request() as never, response as never, id);
      assert.equal(writes.filter(value => value.includes('event: text_delta')).length, 401);
      assert.equal(hydrates, 1); assert.ok(writes.findIndex(value => value.startsWith('id: 401\n')) < writes.findIndex(value => value.startsWith('event: snapshot')));
    });

    await t.test('missing replay and an ahead cursor reset safely to canonical state without dispatch', async () => {
      for (const cursor of ['1', '999']) {
        const id = await create();
        await client`insert into council_stream_events(session_id,seq,owner,revision,event_type,payload)
          values(${id},1,${owner},1,'text_delta','{"text":"old"}'),(${id},3,${owner},1,'text_delta','{"text":"incomplete suffix"}')`;
        await client`update council_sessions set status='completed' where id=${id}`;
        const { response, writes } = output(); let hydrates = 0;
        const controller = new ResearchConversationsController({ assertStreamVisible: async () => {}, get: async () => { hydrates++; return view(id, 'completed', [{ content: 'compensated final' }]); } } as never, db);
        await controller.events(request(cursor) as never, response as never, id);
        assert.ok(writes.some(value => value.includes('event: reset') && value.includes('"cursor":"3"')));
        assert.ok(!writes.some(value => value.includes('incomplete suffix'))); assert.equal(hydrates, 1);
        assert.equal(writes.filter(value => value.includes('compensated final')).length, 1);
      }
    });

    await t.test('low-frequency snapshot compensates a saved message without a stream event or session update', async sub => {
      const id = await create(); let hydrates = 0;
      const { response, writes } = output();
      const controller = new ResearchConversationsController({ assertStreamVisible: async () => {}, get: async () => {
        hydrates++; const messages = await client`select content from council_messages where session_id=${id}`; return view(id, 'running', messages);
      } } as never, db);
      const work = controller.events(request() as never, response as never, id);
      await until(() => hydrates === 1);
      await client`insert into council_messages(owner,session_id,role,member_name,revision,content,tokens_used) values(${owner},${id},'system','fixture',1,'saved without event',0)`;
      const realNow = Date.now;
      sub.mock.method(Date, 'now', () => realNow() + 16_000);
      await until(() => writes.some(value => value.includes('saved without event')));
      response.destroy(); await work; sub.mock.restoreAll();
      assert.equal(hydrates, 2);
    });
  } finally {
    await client.end({ timeout: 1 }); await admin.unsafe(`drop schema if exists ${namespace} cascade`); await admin.end({ timeout: 1 });
  }
});

import { z } from 'zod';
import { EventEmitter } from 'node:events';
import { assertTeamExecutionFence } from '../../database/team-context';
import { councilSessions } from '../../database/council.schema';
import { and, eq, isNull } from 'drizzle-orm';
import { BadRequestException, HttpException, NotFoundException } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from '../../common/platform';
import { PublicJsonStream } from '../research-core/public-json-stream';
import type { ModelStreamObserver } from '../research-core/model-step.interface';
import { randomUUID } from 'node:crypto';

const streamBatchSchema = z.object({ revision: z.number().int(), status: z.enum(['idle','running','completed','paused','failed']),
      updated_at: z.coerce.date(), latest_seq: z.string().regex(/^\d+$/u), events: z.array(z.object({
        seq: z.string().regex(/^\d+$/u), revision: z.number().int(), event_type: z.enum(['text_delta','progress','reset']),
        payload: z.record(z.string(), z.unknown()),
      })) });

export function streamCursor(value: unknown): string {
  if (value === undefined || value === '') return '0';
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]{0,17})$/u.test(value)) throw new BadRequestException('INVALID_STREAM_CURSOR');
  return value;
}
export function isArchivedStreamMember(error: unknown): boolean {
  const reason = error instanceof HttpException ? error.getResponse() : undefined;
  return typeof reason === 'object' && reason !== null && 'code' in reason && reason.code === 'AGENT_ARCHIVED';
}

/** Append only public previews. Locking the session serializes allocation AND commit order. */
export class CouncilStreamService {
  private static readonly changed = new EventEmitter();
  constructor(private readonly db: PostgresJsDatabase) {}
  async append(owner: string, sessionId: string, revision: number, type: 'text_delta' | 'progress' | 'reset', payload: object): Promise<void> {
    await this.db.transaction(async tx => {
      const [row] = await tx.select().from(councilSessions).where(and(eq(councilSessions.owner, owner), eq(councilSessions.id, sessionId),
        eq(councilSessions.revision, revision), isNull(councilSessions.deletedAt), eq(councilSessions.status, 'running'))).for('update');
      if (!row) throw new Error('STREAM_SCOPE_CHANGED');
      await assertTeamExecutionFence(tx, owner, row.teamContext ?? row.checkpoint?.teamContext);
      await tx.execute(sql`insert into council_stream_events(session_id,seq,owner,revision,event_type,payload)
        select ${sessionId}::uuid,coalesce(max(seq),0)+1,${owner},${revision},${type},${JSON.stringify(payload)}::jsonb
        from council_stream_events where session_id=${sessionId}::uuid`);
    });
    CouncilStreamService.changed.emit(sessionId);
  }
  observer(owner: string, sessionId: string, revision: number, memberId: string,
    authorize?: () => Promise<void>): ModelStreamObserver {
    const projection = new PublicJsonStream(), streamId = randomUUID();
    let pending = '', first = true, timer: ReturnType<typeof setTimeout> | undefined;
    let tail = Promise.resolve(), failure: unknown, archived = false;
    const flush = async (): Promise<void> => {
      clearTimeout(timer); timer = undefined;
      const text = pending; pending = '';
      if (text) {
        const write = tail.then(async () => {
          if (failure) throw failure;
          if (archived) return;
          try {
            await authorize?.();
            await this.append(owner, sessionId, revision, 'text_delta', { streamId, memberId, text, provisional: true });
          } catch (error) {
            if (!isArchivedStreamMember(error)) throw error;
            // Stop publishing text while the existing transport drains its receipt.
            archived = true;
          }
        });
        tail = write.catch(error => { failure = error; });
        await write;
      } else await tail;
      if (failure) throw failure;
    };
    const schedule = () => {
      if (timer) return;
      timer = setTimeout(() => { void flush().catch(error => { failure = error; }); }, 75);
      timer.unref();
    };
    return { onText: async delta => {
      if (failure) throw failure;
      if (archived) return '';
      const text = projection.push(delta);
      pending += text;
      if (pending && first) { first = false; await flush(); }
      else if (pending.length >= 512) await flush();
      else if (pending) schedule();
      return archived ? '' : text;
    }, flush: async () => { await flush(); }, reset: async () => {
      clearTimeout(timer); pending = '';
      await tail;
      if (archived) return;
      try { await this.append(owner, sessionId, revision, 'reset', { streamId, memberId }); }
      catch { /* Cleanup is advisory; the authenticated terminal snapshot clears previews too. */ }
    } };
  }

  /** Same-process writes wake subscribers immediately; the bounded timer covers other workers/restarts. */
  wait(sessionId: string, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.resolve();
    return new Promise(resolve => {
      const done = () => {
        clearTimeout(timer);
        CouncilStreamService.changed.off(sessionId, done);
        signal.removeEventListener('abort', done); resolve();
      };
      const timer = setTimeout(done, 750);
      CouncilStreamService.changed.once(sessionId, done);
      signal.addEventListener('abort', done, { once: true });
    });
  }
  /** One indexed read supplies both replay data and the lightweight state used by idle subscribers. */
  async readBatch(owner: string, sessionId: string, cursor: string) {
    cursor = streamCursor(cursor);
    const [row] = await this.db.execute(sql`select s.revision,s.status,s.updated_at,
      coalesce((select max(e.seq) from council_stream_events e where e.session_id=s.id),0)::text as latest_seq,
      coalesce((select jsonb_agg(jsonb_build_object('seq',e.seq::text,'revision',e.revision,
        'event_type',e.event_type,'payload',e.payload) order by e.seq) from (
          select seq,revision,event_type,payload from council_stream_events
          where owner=${owner} and session_id=s.id and seq>${cursor}::bigint and revision=s.revision
          order by seq limit 200
        ) e),'[]'::jsonb) as events
      from council_sessions s where s.owner=${owner} and s.id=${sessionId}::uuid and s.deleted_at is null`);
    if (!row) throw new NotFoundException('Research conversation not found');
    const batch = streamBatchSchema.parse(row);
    return { ...batch, cursorAhead: BigInt(cursor) > BigInt(batch.latest_seq) };
  }
  async read(owner: string, sessionId: string, cursor: string) {
    const batch = await this.readBatch(owner, sessionId, cursor);
    if (batch.cursorAhead) throw new BadRequestException('STREAM_CURSOR_AHEAD');
    return batch.events;
  }
}

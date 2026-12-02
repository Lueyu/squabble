import { EventEmitter } from 'node:events';
import { assertTeamExecutionFence } from '../../database/team-context';
import { councilSessions } from '../../database/council.schema';
import { and, eq, isNull } from 'drizzle-orm';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from '../../common/platform';
import { PublicJsonStream } from '../research-core/public-json-stream';
import type { ModelStreamObserver } from '../research-core/model-step.interface';
import { randomUUID } from 'node:crypto';

export function streamCursor(value: unknown): string {
  if (value === undefined || value === '') return '0';
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]{0,17})$/u.test(value)) throw new BadRequestException('INVALID_STREAM_CURSOR');
  return value;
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
    let tail = Promise.resolve(), failure: unknown;
    const flush = async (): Promise<void> => {
      clearTimeout(timer); timer = undefined;
      const text = pending; pending = '';
      if (text) {
        const write = tail.then(async () => {
          if (failure) throw failure;
          await authorize?.();
          await this.append(owner, sessionId, revision, 'text_delta', { streamId, memberId, text, provisional: true });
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
      const text = projection.push(delta);
      pending += text;
      if (pending && first) { first = false; await flush(); }
      else if (pending.length >= 512) await flush();
      else if (pending) schedule();
      return text;
    }, flush: async () => { await flush(); }, reset: async () => {
      clearTimeout(timer); pending = '';
      await tail;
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
  async read(owner: string, sessionId: string, cursor: string) {
    return this.db.transaction(async tx => {
      const rows = await tx.execute(sql`select revision,status from council_sessions where owner=${owner}
        and id=${sessionId}::uuid and deleted_at is null for share`);
      if (!rows.length) throw new NotFoundException('Research conversation not found');
      const [latest] = await tx.execute(sql`select coalesce(max(seq),0)::text as seq from council_stream_events where session_id=${sessionId}::uuid`);
      if (BigInt(cursor) > BigInt(String(latest.seq))) throw new BadRequestException('STREAM_CURSOR_AHEAD');
      const events = await tx.execute(sql`select seq::text,revision,event_type,payload from council_stream_events
        where owner=${owner} and session_id=${sessionId}::uuid and seq>${cursor}::bigint
        and revision=${rows[0].revision} order by council_stream_events.seq limit 200`);
      return events;
    });
  }
}

import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { z } from 'zod';
import { readResearchStream } from '@/api/research-stream';
import type { ResearchConversationView } from '@shared/simple-conversation.interface';

const deltaSchema = z.object({ revision: z.number().int(), streamId: z.string(), memberId: z.string(), text: z.string().max(32_000), provisional: z.literal(true) });
const snapshotSchema = z.object({ id: z.string(), revision: z.number().int(), status: z.string(), initializing: z.boolean().optional(),
  messages: z.array(z.object({ memberId: z.string().optional() }).passthrough()) }).passthrough();
const progressSchema = z.object({ summary: z.string().max(4000), status: z.string(), revision: z.number().int() });
interface StreamObserver {
  onProgress?(event: z.infer<typeof progressSchema>): void;
  onSnapshot?(snapshot: { status: string; revision: number }): void;
}
export function useResearchStream(sessionId: string | null | undefined, active: boolean, observer?: StreamObserver) {
  const latestObserver = useRef(observer);
  latestObserver.current = observer;
  const client = useQueryClient();
  const [previews, setPreviews] = useState<Record<string, { memberId: string; text: string }>>({});
  useEffect(() => {
    setPreviews({});
    if (!sessionId || !active) return;
    const abort = new AbortController();
    let cursor = '0', revision: number | undefined, ended = false, delay = 250;
    const watch = async () => {
      while (!abort.signal.aborted && !ended) {
        try {
          await readResearchStream(sessionId, cursor, abort.signal, frame => {
            if (abort.signal.aborted) return;
            if (frame.id && BigInt(frame.id) <= BigInt(cursor)) return;
            const data: unknown = JSON.parse(frame.data);
            if (frame.event === 'text_delta') {
              const item = deltaSchema.parse(data);
              if (revision !== undefined && revision !== item.revision) setPreviews({});
              revision = item.revision;
              setPreviews(previous => ({ ...previous, [item.streamId]: { memberId: item.memberId,
                text: (previous[item.streamId]?.text ?? '') + item.text } }));
            } else if (frame.event === 'progress') {
              latestObserver.current?.onProgress?.(progressSchema.parse(data));
            } else if (frame.event === 'snapshot') {
              const snapshot = snapshotSchema.parse(data);
              if (snapshot.id !== sessionId) throw new Error('STREAM_SESSION_MISMATCH');
              const prior = client.getQueryData<ResearchConversationView>(['research-conversation', sessionId]);
              const newMembers = new Set(snapshot.messages.slice(prior?.messages.length ?? 0).map(message => message.memberId));
              if (revision !== snapshot.revision || snapshot.status !== 'running') setPreviews({});
              else if (newMembers.size) setPreviews(previous => Object.fromEntries(Object.entries(previous).filter(([, item]) => !newMembers.has(item.memberId))));
              revision = snapshot.revision;
              // The snapshot is the existing authenticated conversation response, with its complete projection.
              client.setQueryData(['research-conversation', sessionId], snapshot);
              void client.invalidateQueries({ queryKey: ['research-runtime', sessionId] });
              latestObserver.current?.onSnapshot?.(snapshot);
              ended = snapshot.status !== 'running' && !snapshot.initializing;
            } else if (frame.event === 'reset') {
              const recovery = z.object({ cursor: z.string().regex(/^(0|[1-9][0-9]{0,17})$/u) }).safeParse(data);
              if (recovery.success) { cursor = recovery.data.cursor; setPreviews({}); }
              const reset = z.object({ streamId: z.string() }).safeParse(data);
              if (reset.success) setPreviews(previous => Object.fromEntries(Object.entries(previous).filter(([key]) => key !== reset.data.streamId)));
              else setPreviews({});
            } else if (frame.event === 'unavailable') { ended = true; setPreviews({}); }
            if (frame.id) cursor = frame.id;
            delay = 250;
          });
        } catch (error) {
          const status = error && typeof error === 'object' && 'response' in error
            ? (error.response as { status?: number })?.status : undefined;
          if (status && [400, 401, 403, 404, 409].includes(status)) { ended = true; setPreviews({}); }
        }
        if (!abort.signal.aborted && !ended) {
          await new Promise<void>(resolve => {
            const done = () => { clearTimeout(timer); abort.signal.removeEventListener('abort', done); resolve(); };
            const timer = setTimeout(done, delay);
            abort.signal.addEventListener('abort', done, { once: true });
          });
          delay = Math.min(5000, delay * 2);
        }
      }
    };
    void watch();
    return () => abort.abort();
  }, [sessionId, active, client]);
  return previews;
}

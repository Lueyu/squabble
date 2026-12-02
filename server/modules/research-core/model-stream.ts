import { z } from 'zod';

export interface StreamTiming {
  requestStartedAtMs: number; firstVisibleTextAtMs: number | null; lastVisibleTextAtMs: number | null;
  ttftMs: number | null; tpotMs: number | null; totalMs: number; retryCount: number;
}
export class VisibleTextTiming {
  readonly requestStartedAtMs = Date.now();
  firstVisibleTextAtMs: number | null = null;
  lastVisibleTextAtMs: number | null = null;
  visible(text: string): void {
    if (!text) return;
    const now = Date.now();
    this.firstVisibleTextAtMs ??= now;
    this.lastVisibleTextAtMs = now;
  }
  finish(outputTokens: number | null, denominatorKnown: boolean, retryCount = 0): StreamTiming {
    return { requestStartedAtMs: this.requestStartedAtMs, firstVisibleTextAtMs: this.firstVisibleTextAtMs,
      lastVisibleTextAtMs: this.lastVisibleTextAtMs,
      ttftMs: this.firstVisibleTextAtMs === null ? null : this.firstVisibleTextAtMs - this.requestStartedAtMs,
      tpotMs: denominatorKnown && Number.isSafeInteger(outputTokens) && outputTokens > 1 && this.firstVisibleTextAtMs !== null
        ? (this.lastVisibleTextAtMs - this.firstVisibleTextAtMs) / (outputTokens - 1) : null,
      totalMs: Date.now() - this.requestStartedAtMs, retryCount };
  }
}

const chunkSchema = z.object({
  id: z.string().optional(), model: z.string().optional(),
  choices: z.array(z.object({ index: z.number().optional(), delta: z.object({
    content: z.string().nullable().optional(), reasoning_content: z.string().nullable().optional(),
    tool_calls: z.array(z.unknown()).optional(),
  }).optional(), finish_reason: z.string().nullable().optional() })).optional(),
  usage: z.object({ prompt_tokens: z.number(), completion_tokens: z.number(), total_tokens: z.number(),
    prompt_tokens_details: z.object({ cached_tokens: z.number().optional() }).passthrough().optional(),
    cache_read_input_tokens: z.number().optional(),
    completion_tokens_details: z.object({ reasoning_tokens: z.number().optional() }).passthrough().optional(),
  }).passthrough().nullable().optional(),
});
export type CompletionChunk = z.infer<typeof chunkSchema>;

/** Bounded UTF-8 SSE parser. EOF without [DONE] is an unknown provider outcome. */
export async function consumeCompletionStream(body: AsyncIterable<Uint8Array>,
  onChunk: (chunk: CompletionChunk) => Promise<void>, signal?: AbortSignal): Promise<void> {
  const decoder = new TextDecoder();
  let buffer = '', size = 0, done = false;
  for await (const bytes of body) {
    signal?.throwIfAborted();
    size += bytes.byteLength;
    if (size > 2_000_000) throw new Error('MODEL_STREAM_LIMIT');
    buffer += decoder.decode(bytes, { stream: true });
    let end: number;
    let separator: RegExpExecArray | null;
    while ((separator = /\r?\n\r?\n/u.exec(buffer))) {
      end = separator.index;
      const frame = buffer.slice(0, end).replace(/\r\n/gu, '\n'); buffer = buffer.slice(end + separator[0].length);
      const data = frame.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
      if (!data) continue;
      if (data === '[DONE]') { done = true; break; }
      await onChunk(chunkSchema.parse(JSON.parse(data)));
    }
    if (done) break;
  }
  if (!done) throw new Error('MODEL_STREAM_INCOMPLETE');
}

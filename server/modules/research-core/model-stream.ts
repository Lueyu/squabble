import { z } from 'zod';

export const MAX_BUFFERED_MODEL_BYTES = 512_000;

export function isJsonResponseMediaType(contentType: unknown): boolean {
  return typeof contentType === 'string'
    && /^application\/(?:json|[a-z0-9][a-z0-9!#$&^_.+-]*\+json)$/iu.test(contentType.split(';', 1)[0].trim());
}

export interface StreamTiming {
  queueMs?: number;
  requestStartedAtMs: number; firstVisibleTextAtMs: number | null; lastVisibleTextAtMs: number | null;
  ttftMs: number | null; tpotMs: number | null; totalMs: number; retryCount: number;
}
export class VisibleTextTiming {
  private readonly startedAtMs = Date.now();
  requestStartedAtMs = this.startedAtMs;
  dispatch(): void { this.requestStartedAtMs = Date.now(); }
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
      totalMs: Date.now() - this.startedAtMs, retryCount };
  }
}

const chunkSchema = z.object({
  id: z.string().optional(), model: z.string().optional(),
  choices: z.array(z.object({ index: z.number().optional(), delta: z.object({
    content: z.string().nullable().optional(), refusal: z.unknown().optional(), reasoning_content: z.string().nullable().optional(),
    tool_calls: z.array(z.unknown()).optional(),
  }).optional(), finish_reason: z.string().nullable().optional() })).optional(),
  usage: z.object({ prompt_tokens: z.number().optional(), completion_tokens: z.number().optional(), total_tokens: z.number().optional(),
    input_tokens: z.number().optional(), output_tokens: z.number().optional(),
    cache_creation_input_tokens: z.number().optional(),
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


/** Error bodies must be drained under their provider slot before deciding they are unbilled. */
export function readGatewayErrorBody(body: ReadableStream<Uint8Array> | null, signal?: AbortSignal): Promise<string> {
  return readBoundedResponseText(body, 32_000, signal);
}

export async function readBoundedResponseText(body: ReadableStream<Uint8Array> | null, limit: number,
  signal?: AbortSignal): Promise<string> {
  if (!body) return '';
  const reader = body.getReader(), decoder = new TextDecoder();
  const abort = () => { void reader.cancel().catch(() => {}); };
  signal?.addEventListener('abort', abort, { once: true });
  let text = '', size = 0;
  try {
    signal?.throwIfAborted();
    while (true) {
      const chunk = await reader.read(); signal?.throwIfAborted();
      if (chunk.done) return text + decoder.decode();
      size += chunk.value.byteLength;
      if (size > limit) throw new Error('MODEL_RESPONSE_BODY_LIMIT');
      text += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    signal?.removeEventListener('abort', abort);
    await reader.cancel().catch(() => {}); reader.releaseLock();
  }
}
export function gatewayBodyHasInferenceEvidence(text: string): boolean {
  // Truncated/malformed inference receipts cannot prove an unbilled rejection either.
  if (/data:|"usage"\s*:|"choices"\s*:\s*\[\s*[^\]\s]/u.test(text)) return true;
  try {
    const body: unknown = JSON.parse(text);
    return Boolean(body && typeof body === 'object' && ('usage' in body || 'choices' in body && Array.isArray(body.choices) && body.choices.length));
  } catch { return false; }
}

import http from './http';

export interface StreamFrame { event: string; id?: string; data: string }
/** Fetch adapter preserves the application's Bearer auth and one-time refresh interceptor. */
export async function readResearchStream(id: string, cursor: string, signal: AbortSignal,
  onFrame: (frame: StreamFrame) => void): Promise<void> {
  const response = await http.get<ReadableStream<Uint8Array>>(`/api/research-conversations/${encodeURIComponent(id)}/events`, {
    adapter: 'fetch', responseType: 'stream', timeout: 0, signal, headers: { 'Last-Event-ID': cursor },
  });
  const reader = response.data.getReader(), parser = new ResearchSseParser(onFrame);
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      parser.push(chunk.value);
    }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}
export class ResearchSseParser {
  private buffer = '';
  private decoder = new TextDecoder();
  constructor(private readonly emit: (frame: StreamFrame) => void) {}
  push(bytes: Uint8Array): void {
    this.buffer += this.decoder.decode(bytes, { stream: true });
    if (this.buffer.length > 4_000_000) throw new Error('STREAM_FRAME_TOO_LARGE');
    let separator: RegExpExecArray | null;
    while ((separator = /\r?\n\r?\n/u.exec(this.buffer))) {
      const frame = this.buffer.slice(0, separator.index).replace(/\r\n/gu, '\n');
      this.buffer = this.buffer.slice(separator.index + separator[0].length);
      let event = 'message', id: string | undefined;
      const data: string[] = [];
      for (const line of frame.split('\n')) {
        const colon = line.indexOf(':');
        const field = colon < 0 ? line : line.slice(0, colon);
        const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /u, '');
        if (field === 'event') event = value;
        if (field === 'id' && /^(0|[1-9][0-9]{0,17})$/u.test(value)) id = value;
        if (field === 'data') data.push(value);
      }
      if (data.length) this.emit({ event, id, data: data.join('\n') });
    }
  }
}

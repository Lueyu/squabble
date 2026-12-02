/** Extract only explicitly public JSON string paths; never forward syntax, reasoning or tool arguments. */
export class PublicJsonStream {
  private source = '';
  private sent = '';
  push(delta: string): string {
    this.source += delta;
    if (this.source.length > 512_000) throw new Error('PUBLIC_STREAM_LIMIT');
    const text = publicPrefix(this.source);
    if (!text.startsWith(this.sent)) return '';
    const next = text.slice(this.sent.length); this.sent = text;
    return next;
  }
}
function publicPrefix(source: string): string {
  let i = 0, output = '';
  const white = () => { while (/\s/u.test(source[i] ?? '') && i < source.length) i++; };
  function string(): { value: string; complete: boolean } {
    const start = i++;
    while (i < source.length) {
      if (source[i] === '\\') { i += 2; continue; }
      if (source[i++] === '"') return { value: JSON.parse(source.slice(start, i)), complete: true };
    }
    let partial = source.slice(start + 1, i);
    // Never expose incomplete escapes or half a surrogate pair.
    partial = partial.replace(/\\(?:u[0-9a-fA-F]{0,3})?$/u, '');
    try { return { value: JSON.parse('"' + partial + '"').replace(/[\uD800-\uDBFF]$/u, ''), complete: false }; }
    catch { return { value: '', complete: false }; }
  }
  function value(path: string[]): boolean {
    white();
    if (source[i] === '"') {
      const item = string();
      if (path.length === 1 && path[0] === 'content'
        || path.length === 2 && path[0] === 'response' && path[1] === 'thesis') output += item.value;
      return item.complete;
    }
    const open = source[i];
    if (open === '{' || open === '[') {
      i++; white();
      if (source[i] === (open === '{' ? '}' : ']')) { i++; return true; }
      let index = 0;
      while (i < source.length) {
        let key = String(index++);
        if (open === '{') {
          if (source[i] !== '"') return false;
          const item = string(); if (!item.complete) return false; key = item.value;
          white(); if (source[i++] !== ':') return false;
        }
        if (!value([...path, key])) return false;
        white();
        if (source[i] === (open === '{' ? '}' : ']')) { i++; return true; }
        if (source[i++] !== ',') return false;
        white();
      }
      return false;
    }
    const start = i;
    while (i < source.length && !/[\s,}\]]/u.test(source[i])) i++;
    return i > start && i < source.length;
  }
  try { value([]); } catch { return ''; }
  return output;
}

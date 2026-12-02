/** A live guard is polled serially; stop/revision failures abort the in-flight transport. */
export function gatewayCancellation(signal?: AbortSignal, shouldContinue?: () => Promise<boolean>, pollMs = 250) {
  const controller = new AbortController();
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let checking: Promise<void> | undefined;
  const abort = () => controller.abort(new Error('LLM request cancelled'));
  const check = async () => {
    controller.signal.throwIfAborted();
    checking ??= (async () => {
      if (shouldContinue && !await shouldContinue()) abort();
    })().finally(() => { checking = undefined; });
    await checking;
    controller.signal.throwIfAborted();
  };
  const poll = async () => {
    try { await check(); } catch { abort(); }
    if (!disposed && !controller.signal.aborted && shouldContinue) timer = setTimeout(() => { void poll(); }, pollMs);
  };
  if (signal?.aborted) abort();
  else signal?.addEventListener('abort', abort, { once: true });
  return {
    signal: controller.signal,
    check,
    start() { if (shouldContinue && !disposed) timer = setTimeout(() => { void poll(); }, pollMs); },
    dispose() {
      disposed = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    },
  };
}

import type { Request } from 'express';

/** Only request abort / premature response close cancels a synchronous generation, not normal request-body completion. */
export function httpGatewayCancellation(request: Request) {
  const controller = new AbortController();
  const abort = () => controller.abort(new Error('LLM request cancelled'));
  const close = () => { if (!request.res?.writableEnded) abort(); };
  request.once('aborted', abort);
  request.res?.once('close', close);
  if (request.aborted || request.res?.destroyed) abort();
  return { signal: controller.signal, dispose() {
    request.removeListener('aborted', abort);
    request.res?.removeListener('close', close);
  } };
}

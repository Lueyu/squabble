/** Shared by standard completion and SDK transports; no SDK-owned paid retries. */
export class GatewayCircuitOpen extends Error {
  constructor() { super('LLM_CIRCUIT_OPEN'); }
}
export class GatewayUnbilledTransportError extends Error {
  constructor() { super('LLM_PRECONNECT_FAILED'); }
}

export function parseRetryAfterMs(value: unknown, now = Date.now()): number | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return seconds >= 0 && Number.isSafeInteger(Math.ceil(seconds * 1000)) ? Math.ceil(seconds * 1000) : undefined;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - now) : undefined;
}

export function retryDelayMs(attempt: number, retryAfterMs?: number, baseMs = 250, random = Math.random): number {
  const jitter = Math.floor(random() * (Math.min(30_000, baseMs * 2 ** attempt) + 1));
  // Retry-After is a lower bound, never shortened to fit the jitter cap.
  return Math.max(jitter, retryAfterMs ?? 0);
}

export function sleepWithAbort(ms: number, signal?: AbortSignal, now = () => performance.now()): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason ?? new Error('LLM request cancelled'));
  if (!Number.isFinite(ms) || ms < 0) return Promise.reject(new RangeError('Invalid gateway wait'));
  if (ms === 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const deadline = now() + ms;
    let timer: ReturnType<typeof setTimeout>;
    const abort = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      reject(signal.reason ?? new Error('LLM request cancelled'));
    };
    const schedule = () => {
      const remaining = deadline - now();
      if (remaining <= 0) {
        signal?.removeEventListener('abort', abort);
        resolve();
      } else {
        // Node clamps overflowing timers to 1ms. Keep the original deadline and
        // wait in representable chunks, including after an early timer wakeup.
        timer = setTimeout(schedule, Math.min(2_147_483_647, Math.ceil(remaining)));
      }
    };
    signal?.addEventListener('abort', abort, { once: true });
    schedule();
  });
}

export const unbilledGatewayStatuses = new Set([429, 502, 503, 504]);
export function isPreConnectFailure(error: unknown): boolean {
  if (!error || typeof error !== 'object' || !('code' in error)) return false;
  // Reset, write failure, timeout and generic network errors prove nothing about billing.
  return ['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED'].includes(String(error.code));
}

interface ProviderState {
  active: number;
  tokens: number;
  refilledAt: number;
  failures: number;
  openUntil: number;
  probe: boolean;
}
export interface GatewayLimits {
  concurrency: number;
  burst: number;
  requestsPerSecond: number;
  failureThreshold: number;
  cooldownMs: number;
}
const defaults: GatewayLimits = { concurrency: 8, burst: 20, requestsPerSecond: 10, failureThreshold: 5, cooldownMs: 30_000 };

/** Process-local provider bulkhead. Cluster-wide quotas remain the budget ledger's responsibility. */
export class GatewayResilience {
  private readonly states = new Map<string, ProviderState>();
  constructor(private readonly limits: GatewayLimits = defaults, private readonly now = () => performance.now()) {}

  async acquire(provider: string, signal?: AbortSignal): Promise<{ finish(outcome: 'success' | 'failure' | 'neutral'): void }> {
    let state = this.states.get(provider);
    if (!state) {
      state = { active: 0, tokens: this.limits.burst, refilledAt: this.now(), failures: 0, openUntil: 0, probe: false };
      this.states.set(provider, state);
    }
    for (;;) {
      signal?.throwIfAborted();
      const now = this.now();
      if (state.openUntil > now || state.openUntil && state.probe) throw new GatewayCircuitOpen();
      state.tokens = Math.min(this.limits.burst, state.tokens + (now - state.refilledAt) * this.limits.requestsPerSecond / 1000);
      state.refilledAt = now;
      if (state.active < this.limits.concurrency && state.tokens >= 1) break;
      const delay = state.active >= this.limits.concurrency ? 50
        : Math.max(1, Math.min(50, Math.ceil((1 - state.tokens) * 1000 / this.limits.requestsPerSecond)));
      await sleepWithAbort(delay, signal, this.now);
    }
    state.active++;
    state.tokens--;
    const isProbe = Boolean(state.openUntil);
    if (isProbe) state.probe = true;
    let finished = false;
    return { finish: outcome => {
      if (finished) return;
      finished = true;
      state.active--;
      if (isProbe) state.probe = false;
      if (outcome === 'success' && (isProbe || !state.openUntil)) { state.failures = 0; state.openUntil = 0; }
      else if (outcome === 'failure' || isProbe) {
        state.failures++;
        if (isProbe || state.failures >= this.limits.failureThreshold) state.openUntil = this.now() + this.limits.cooldownMs;
      }
    } };
  }
}

export const modelGateway = new GatewayResilience();

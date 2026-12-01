export interface RuntimeLimits {
  maxSteps: number;
  maxToolCallsPerStep: number;
  maxInvocations: number;
  maxMessageHistoryBytes: number;
}
export const DEFAULT_MAX_MESSAGE_HISTORY_BYTES = 48_000;
export const DEFAULT_RUNTIME_LIMITS: Readonly<RuntimeLimits> = Object.freeze({
  maxSteps: 6, maxToolCallsPerStep: 4, maxInvocations: 24,
  maxMessageHistoryBytes: DEFAULT_MAX_MESSAGE_HISTORY_BYTES,
});

/** Callers may reduce the frozen limits, never increase the controlled-loop envelope. */
export function runtimeLimits(policy: Record<string, unknown>): RuntimeLimits {
  const bounded = (value: unknown, ceiling: number, floor = 1): number => {
    if (value === undefined) return ceiling;
    if (!Number.isSafeInteger(value) || Number(value) < floor || Number(value) > ceiling) throw new Error('RUNTIME_LIMIT_INVALID');
    return Number(value);
  };
  const maxMessageHistoryBytes = policy.maxMessageHistoryBytes === undefined
    ? DEFAULT_MAX_MESSAGE_HISTORY_BYTES
    : bounded(policy.maxMessageHistoryBytes, 256_000, 1_024);
  return {
    maxSteps: bounded(policy.maxSteps, 6),
    maxToolCallsPerStep: bounded(policy.maxToolCallsPerStep, 4),
    maxInvocations: bounded(policy.maxInvocations ?? policy.maxTools, 24),
    maxMessageHistoryBytes,
  };
}

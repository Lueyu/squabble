import type { ModelMessage } from 'ai';
import type { AgentToolCatalogSnapshot } from '../../../shared/agent-tooling.interface';
import type { RuntimeToolCall } from '../../../shared/research-runtime.interface';

/** Complete, credential-free request persisted and hashed before any transport. */
export interface ModelStepRequest {
  promptVersion?: string;
  promptVersions?: string[];
  /** Packing contract is explicit so already-saved stamped requests retain their original order. */
  promptPrefixVersion?: 1;
  owner: string;
  connectionId: string;
  connectionRevision: number;
  /** Private fingerprint of endpoint, selected model configuration and credential. */
  connectionConfigHash?: string;
  model: string;
  /** Absent on f68e779 receipts: frozen snapshot first. New runs pin the packing algorithm. */
  prefixPackingVersion?: 'static-first@1';
  messages: ModelMessage[];
  catalog: AgentToolCatalogSnapshot;
  maxOutputTokens?: number;
  timeoutMs?: number;
  /** Optional step-level tool selection control (e.g. 'none' on forced final convergence step). */
  toolChoice?: 'auto' | 'none';
  /** Only an explicitly configured connection capability may select this protocol. */
  jsonActionMode?: boolean;
  /** Explicit compatible-gateway hint only; this adapter still uses OpenAI chat completions. */
  promptCaching?: boolean;
}
export type ModelStepTransportErrorKind =
  | 'pre_execution_rejected'
  | 'rate_limited'
  | 'upstream_unavailable'
  | 'transport_unknown';

export class ModelStepTransportError extends Error {
  readonly kind: ModelStepTransportErrorKind;
  readonly httpStatus?: number;
  readonly code: string;
  readonly retryAfterMs?: number;

  constructor(init: {
    kind: ModelStepTransportErrorKind;
    code: string;
    httpStatus?: number;
    retryAfterMs?: number;
    message?: string;
    cause?: unknown;
  }) {
    super(init.message ?? init.code, init.cause !== undefined ? { cause: init.cause } : undefined);
    this.name = 'ModelStepTransportError';
    this.kind = init.kind;
    this.code = init.code;
    this.httpStatus = init.httpStatus;
    this.retryAfterMs = init.retryAfterMs;
  }
}
export interface ModelStepUsage {
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  cachedInputTokens?: number | null;
  reasoningTokens?: number | null;
  cacheCreationInputTokens?: number | null;
}
export type ModelStepResponseError = 'MODEL_OUTPUT_REJECTED' | 'MODEL_OUTPUT_LIMIT' | 'MODEL_EMPTY_RESPONSE' | 'MODEL_RESPONSE_INVALID';

export interface ModelStepResult {
  /** Stored with the encrypted receipt so replay observes the same terminal outcome. */
  responseErrorCode?: ModelStepResponseError;
  text: string;
  toolCalls: Array<RuntimeToolCall & { invalid?: boolean }>;
  finishReason: string;
  usage: ModelStepUsage | null;
  providerRequestId: string | null;
  reportedModel?: string;
}
export function modelStepResponseError(receipt: ModelStepResult): ModelStepResponseError | undefined {
  if (receipt.responseErrorCode) return receipt.responseErrorCode;
  // Receipts written before responseErrorCode carry the SDK's normalized finish reason.
  switch (receipt.finishReason) {
    case 'content-filter': case 'content_filter': case 'safety': case 'refusal': return 'MODEL_OUTPUT_REJECTED';
    case 'length': return 'MODEL_OUTPUT_LIMIT';
    case 'stop':
      return receipt.text?.trim() || receipt.toolCalls.length ? undefined : 'MODEL_EMPTY_RESPONSE';
    case 'tool-calls': case 'tool_calls': case 'function_call':
      return receipt.toolCalls.length ? undefined : 'MODEL_RESPONSE_INVALID';
    default: return 'MODEL_RESPONSE_INVALID';
  }
}

export interface ModelStepConnection { baseUrl: string; apiKey: string }
/** Volatile instrumentation must never enter the durable request hash. */
export interface StepObservation {
  stepId: string;
  identity: Pick<import('../../../shared/research-runtime.interface').RuntimeIdentity, 'sessionId' | 'revision' | 'taskId' | 'attemptId' | 'cycleId' | 'memberId'>;
  guardMs: number;
  assembleMs: number;
  promptVersion?: string;
}
export interface ModelStepPort {
  stream?(request: ModelStepRequest, signal?: AbortSignal, observer?: ModelStreamObserver): Promise<ModelStepResult>;
  generate(request: ModelStepRequest, signal?: AbortSignal, context?: StepObservation): Promise<ModelStepResult>;
}

export interface ModelStreamObserver {
  context?: StepObservation;
  /** Opt in only when provider output tokens count exclusively the public visible text. */
  outputTokenBasis?: 'visible_text';
  /** Returns the publicly projected text. Returning void records no visible text. */
  onText?(text: string): Promise<string | void>;
  flush?(): Promise<string | void>;
  reset?(): Promise<void>;
  onTiming?(timing: import('./model-stream').StreamTiming): void;
}

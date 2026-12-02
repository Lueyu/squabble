import type { ModelMessage } from 'ai';
import type { AgentToolCatalogSnapshot } from '../../../shared/agent-tooling.interface';
import type { RuntimeToolCall } from '../../../shared/research-runtime.interface';

/** Complete, credential-free request persisted and hashed before any transport. */
export interface ModelStepRequest {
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
export interface ModelStepResult {
  text: string;
  toolCalls: Array<RuntimeToolCall & { invalid?: boolean }>;
  finishReason: string;
  usage: ModelStepUsage | null;
  providerRequestId: string | null;
}
export interface ModelStepConnection { baseUrl: string; apiKey: string }
export interface ModelStepPort {
  generate(request: ModelStepRequest, signal?: AbortSignal): Promise<ModelStepResult>;
}

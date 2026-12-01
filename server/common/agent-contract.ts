import { createHash } from 'node:crypto';
import { z } from 'zod';
import { AGENT_DATA_CLASSES, AGENT_TOOL_EFFECTS } from '@shared/agent-tooling.interface';
import type {
  AgentToolDescriptor, AgentToolErrorResult, AgentToolResultEnvelope, AgentToolValidationIssue,
} from '@shared/agent-tooling.interface';
import type { ResearchToolResult } from '@shared/research-tools.interface';
import type {
  RuntimeActionPayload, RuntimeApprovalPreview, RuntimeBudgetBalance,
  RuntimeDispatchIdentity, RuntimeFrozenInputSnapshot, RuntimePlannedToolCall,
  RuntimeState, RuntimeToolBatchPlan, RuntimeToolCall, RuntimeTransition,
} from '@shared/research-runtime.interface';

const HASH = /^[a-f0-9]{64}$/u;
const MAX_SCHEMA_BYTES = 65_536;
const MAX_SCHEMA_DEPTH = 16;
const COMPACT_SUMMARY_CHARS = 1_200;
const idSchema = z.string().trim().min(1).max(160).regex(/^[^\u0000-\u001f]+$/u);

/** Canonicalization deliberately rejects lossy JSON values before hashing. */
function canonicalJson(value: unknown, ancestors: Set<object> = new Set()): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (!value || typeof value !== 'object' || ancestors.has(value)) throw new Error('INVALID_JSON');
  const prototype = Object.getPrototypeOf(value);
  if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null) throw new Error('INVALID_JSON');
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      // Array holes would otherwise silently become null during serialization.
      if (Object.keys(value).length !== value.length) throw new Error('INVALID_JSON');
      return `[${value.map(item => canonicalJson(item, ancestors)).join(',')}]`;
    }
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(object[key], ancestors)}`).join(',')}}`;
  } finally {
    ancestors.delete(value);
  }
}

export function canonicalHash(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}

/** Billing corrections are audited facts; they never reopen a closed workflow. */
export function assertRuntimeTransition(from: RuntimeState, to: RuntimeState, context: RuntimeTransition): void {
  if (context.event === 'billing_correction' && from === to
    && ['provider_unknown', 'result_received', 'accepted', 'failed', 'cancelled', 'settled_unknown'].includes(from)) return;
  if (context.event === 'reparse'
    && (from === 'failed' && (to === 'result_received' || to === 'failed')
      || from === 'result_received' && to === 'result_received')) {
    if (!context.hasStoredResponse || !context.parseAttemptId?.trim()) throw new Error('RUNTIME_REPARSE_REQUIRES_RESPONSE_AND_AUDIT');
    return;
  }
  const transitions = new Set([
    'queued:start:running', 'queued:cancel:cancelled',
    'running:start:running', 'running:wait_approval:waiting_approval',
    'running:provider_unknown:provider_unknown', 'running:provider_result:result_received',
    'running:cancel:cancelling', 'running:cancel:cancelled', 'running:cancel_confirmed:cancelled',
    'running:expire:queued', 'running:fail:failed',
    'waiting_approval:approve:running', 'waiting_approval:resume:running',
    'waiting_approval:edit_preview:waiting_approval',
    'waiting_approval:reject:cancelled', 'waiting_approval:expire:cancelled',
    'waiting_approval:cancel:cancelled', 'waiting_approval:provider_unknown:provider_unknown',
    'provider_unknown:provider_unknown:provider_unknown',
    'provider_unknown:provider_result:result_received', 'provider_unknown:provider_terminated:failed',
    'provider_unknown:cancel_confirmed:cancelled', 'provider_unknown:close_unknown:settled_unknown',
    'cancelling:cancel_confirmed:cancelled', 'cancelling:cancel:cancelled',
    'cancelling:provider_unknown:provider_unknown', 'cancelling:provider_result:cancelled',
    'result_received:start:running', 'result_received:wait_approval:waiting_approval',
    'result_received:provider_result:result_received', 'result_received:provider_unknown:provider_unknown',
    'result_received:accept:accepted', 'result_received:parse_failed:failed',
    'result_received:fail:failed', 'result_received:cancel:cancelled',
    'failed:parse_failed:failed', 'failed:fail:failed',
    'failed:cancel:cancelled', 'failed:provider_unknown:provider_unknown',
  ]);
  if (!transitions.has(`${from}:${context.event}:${to}`)) throw new Error('RUNTIME_TRANSITION_NOT_ALLOWED');
  if (['provider_terminated', 'cancel_confirmed'].includes(context.event) && !context.providerTerminationConfirmed) {
    throw new Error('RUNTIME_PROVIDER_FACT_REQUIRED');
  }
}

/** A replay is scoped to its owner and exact canonical provider request. */
export function assertDispatchReplay(prior: RuntimeDispatchIdentity, next: RuntimeDispatchIdentity): 'reuse' {
  if (prior.owner !== next.owner || prior.dispatchKey !== next.dispatchKey || prior.requestHash !== next.requestHash) {
    throw new Error('DISPATCH_IDENTITY_CONFLICT');
  }
  return 'reuse';
}

export function availableBudget(balance: RuntimeBudgetBalance): number {
  const values = [balance.limit, balance.settled, ...balance.inFlight];
  if (values.some(value => !Number.isFinite(value) || value < 0)) throw new Error('INVALID_BUDGET');
  return Math.max(0, balance.limit - balance.settled - balance.inFlight.reduce((sum, value) => sum + value, 0));
}

const descriptorSchema = z.strictObject({
  id: idSchema, connectionId: idSchema.nullable(), catalogVersionId: idSchema,
  schemaHash: z.string().regex(HASH), name: idSchema, description: z.string().min(1).max(8_192),
  inputSchema: z.record(z.string(), z.unknown()), effect: z.enum(AGENT_TOOL_EFFECTS),
  dataClasses: z.array(z.enum(AGENT_DATA_CLASSES)).min(1).max(4),
  timeoutMs: z.number().int().min(1).max(3_600_000),
  maxOutputBytes: z.number().int().min(1).max(64 * 1024 * 1024),
  supportsCancellation: z.boolean(), supportsStatusLookup: z.boolean(),
  remoteIdempotency: z.enum(['supported', 'unsupported', 'unknown']),
});

function inspectSchema(value: unknown, depth: number): void {
  if (depth > MAX_SCHEMA_DEPTH) throw new Error('TOOL_SCHEMA_DEPTH');
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    value.forEach(item => inspectSchema(item, depth + 1));
    return;
  }
  for (const [key, child] of Object.entries(value)) {
    if (['$ref', '$dynamicRef', '$recursiveRef'].includes(key)
      && (typeof child !== 'string' || !child.startsWith('#'))) throw new Error('TOOL_SCHEMA_REF');
    inspectSchema(child, depth + 1);
  }
}

export function validateAgentToolDescriptor(value: unknown): AgentToolDescriptor {
  const result = descriptorSchema.safeParse(value);
  if (!result.success) throw new Error('TOOL_DESCRIPTOR_INVALID');
  if (Buffer.byteLength(canonicalJson(result.data.inputSchema), 'utf8') > MAX_SCHEMA_BYTES) throw new Error('TOOL_SCHEMA_SIZE');
  inspectSchema(result.data.inputSchema, 0);
  return { ...result.data, connectionId: result.data.connectionId ?? null };
}

/** There is no SDK execution or approval state machine nested inside the runtime. */
export function assertRuntimeExecutionPolicy(value: unknown): void {
  if (!value || typeof value !== 'object') throw new Error('RUNTIME_POLICY_INVALID');
  const policy = value as Record<string, unknown>;
  if (policy.loopOwner !== 'runtime' || policy.maxModelRequestsPerStep !== 1 || policy.sdkRetries !== 0
    || policy.sdkToolExecution !== false || policy.sdkToolApproval !== false || policy.providerExecutedWrites !== false) {
    throw new Error('RUNTIME_POLICY_INVALID');
  }
  if (policy.fallback === null) return;
  const fallback = policy.fallback as Record<string, unknown> | undefined;
  if (!fallback || !idSchema.safeParse(fallback.connectionId).success || fallback.explicitlyConfigured !== true
    || fallback.visible !== true || fallback.errorTriggered !== false) throw new Error('FALLBACK_POLICY_INVALID');
}

/** Completed receipts include failed/partial reads: resume must not silently repeat them. */
export function planToolBatch(calls: RuntimePlannedToolCall[], completedToolCallIds: readonly string[]): RuntimeToolBatchPlan {
  const seen = new Set<string>();
  const completed = new Set(completedToolCallIds);
  const plan: RuntimeToolBatchPlan = { executable: [], parkedWrites: [] };
  for (const call of calls) {
    if (seen.has(call.toolCallId)) throw new Error('DUPLICATE_TOOL_CALL');
    seen.add(call.toolCallId);
    if (completed.has(call.toolCallId)) continue;
    if (call.effect === 'external_write') plan.parkedWrites.push(call);
    else plan.executable.push(call);
  }
  return plan;
}

/** A preview edit is local and stays on its original model step. */
export function reviseActionPreview(preview: RuntimeApprovalPreview, payload: RuntimeActionPayload, now: number): RuntimeApprovalPreview {
  if (preview.state !== 'waiting_approval') throw new Error('PREVIEW_STATE_INVALID');
  if (!Number.isSafeInteger(now) || now < 0) throw new Error('PREVIEW_TIME_INVALID');
  const revision = preview.revision + 1;
  const snapshot = JSON.parse(canonicalJson(payload)) as RuntimeActionPayload;
  return { ...preview, payload: snapshot, revision, approval: null, expiresAt: now + 15 * 60 * 1_000,
    payloadHash: canonicalHash({ previewId: preview.id, runId: preview.runId, invocationId: preview.invocationId, revision, payload: snapshot }) };
}

export interface JsonActionContext {
  stepId: string;
  maxToolCalls: number;
  catalog: readonly AgentToolDescriptor[];
  /** The compiled, frozen schema validator; no provider calls or repair callbacks. */
  validateArguments: (tool: AgentToolDescriptor, args: Record<string, unknown>) => string | null;
}
export interface JsonActionResult {
  text: string;
  toolCalls: RuntimeToolCall[];
  toolResults: AgentToolErrorResult[];
  /** A hint to the bounded runtime; this function never schedules that step. */
  requiresNewModelStep: boolean;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function formatToolArgumentValidationError(descriptor: AgentToolDescriptor, args: Record<string, unknown>, malformedJson = false): {
  message: string;
  issues: AgentToolValidationIssue[];
  hint: string;
} | null {
  try {
    const parsed = z.fromJSONSchema(descriptor.inputSchema).safeParse(args);
    if (!malformedJson && parsed.success) return null;
    const issues: AgentToolValidationIssue[] = !parsed.success
      ? parsed.error.issues.slice(0, 8).map(issue => ({
        path: issue.path.length ? issue.path.map(String).join('.') : '(root)',
        message: issue.message,
      }))
      : [];
    const detail = issues.map(item => `${item.path}: ${item.message}`).join('; ');
    const message = malformedJson
      ? detail ? `Malformed JSON arguments (${detail})` : 'Tool arguments must be a valid JSON object matching inputSchema.'
      : detail || 'Tool arguments do not match inputSchema.';
    return {
      message,
      issues,
      hint: 'Correct the listed argument fields to match the tool inputSchema and retry.',
    };
  } catch {
    return {
      message: 'Tool arguments could not be validated against inputSchema.',
      issues: [],
      hint: 'Provide a valid JSON object matching the tool inputSchema.',
    };
  }
}

/** Invalid model actions become ordinary feedback, not transport failures or paid repair. */
export function parseJsonAction(raw: string, context: JsonActionContext): JsonActionResult {
  const result: JsonActionResult = { text: '', toolCalls: [], toolResults: [], requiresNewModelStep: true };
  const error = (code: AgentToolErrorResult['error']['code'], ordinal: number, toolCallId?: string, toolId?: string,
    message?: string, hint?: string, issues?: AgentToolValidationIssue[]): AgentToolErrorResult => ({
    toolCallId: toolCallId ?? `json-action:${context.stepId}:${ordinal}`, toolId: toolId ?? null,
    status: 'failed', error: {
      code, message: message ?? code, retryable: false,
      ...(hint ? { hint } : {}), ...(issues?.length ? { issues } : {}),
    },
  });
  if (!idSchema.safeParse(context.stepId).success || !Number.isSafeInteger(context.maxToolCalls)
    || context.maxToolCalls < 1 || context.maxToolCalls > 4) throw new Error('JSON_ACTION_CONTEXT_INVALID');
  let action: unknown;
  try {
    if (Buffer.byteLength(raw, 'utf8') > MAX_SCHEMA_BYTES) throw new Error('ACTION_SIZE');
    action = JSON.parse(raw);
  } catch {
    result.toolResults.push(error('INVALID_JSON_ACTION', 0));
    return result;
  }
  if (isObject(action) && action.type === 'final' && typeof action.text === 'string' && action.text.trim()
    && Object.keys(action).every(key => ['type', 'text'].includes(key))) {
    return { ...result, text: action.text, requiresNewModelStep: false };
  }
  if (!isObject(action) || action.type !== 'tool_calls' || !Array.isArray(action.toolCalls)
    || action.toolCalls.length === 0 || Object.keys(action).some(key => !['type', 'toolCalls'].includes(key))) {
    result.toolResults.push(error('INVALID_ACTION_SCHEMA', 0));
    return result;
  }
  if (action.toolCalls.length > context.maxToolCalls) {
    result.toolResults.push(error('TOOL_CALL_LIMIT', 0));
    return result;
  }
  const ids = action.toolCalls.filter(isObject).map(call => call.id).filter(id => typeof id === 'string');
  if (new Set(ids).size !== ids.length) {
    result.toolResults.push(error('DUPLICATE_TOOL_CALL', 0));
    return result;
  }
  action.toolCalls.forEach((call: unknown, ordinal: number) => {
    if (!isObject(call) || !idSchema.safeParse(call.id).success || !idSchema.safeParse(call.toolId).success
      || !isObject(call.arguments) || Object.keys(call).some(key => !['id', 'toolId', 'arguments'].includes(key))) {
      result.toolResults.push(error('INVALID_ACTION_SCHEMA', ordinal));
      return;
    }
    const toolCallId = call.id as string;
    const toolId = call.toolId as string;
    const tool = context.catalog.find(candidate => candidate.id === toolId);
    if (!tool) {
      result.toolResults.push(error('UNKNOWN_TOOL', ordinal, toolCallId, toolId));
      return;
    }
    const validationMessage = context.validateArguments(tool, call.arguments);
    if (validationMessage !== null) {
      const detailed = formatToolArgumentValidationError(tool, call.arguments);
      result.toolResults.push(error(
        'INVALID_TOOL_ARGUMENTS',
        ordinal,
        toolCallId,
        toolId,
        validationMessage !== 'INVALID_TOOL_ARGUMENTS' && validationMessage.trim()
          ? validationMessage
          : detailed?.message ?? 'INVALID_TOOL_ARGUMENTS',
        detailed?.hint,
        detailed?.issues,
      ));
      return;
    }
    result.toolCalls.push({ id: toolCallId, toolId, arguments: call.arguments });
  });
  return result;
}

const CONTROL_FLOW_ABORT_CODES = new Set([
  'RUNTIME_STOPPED', 'RUNTIME_LEASE_EXPIRED', 'RUNTIME_SOURCE_OR_SCOPE_CHANGED',
  'RUNTIME_CAPABILITY_REVOKED', 'MODEL_CONNECTION_CHANGED', 'MODEL_CONNECTION_UNAVAILABLE',
  'TOOL_DATA_EGRESS_NOT_AUTHORIZED', 'RUNTIME_DATASET_CHANGED', 'RUNTIME_STATE_BLOCKS_TOOL',
  'RUNTIME_STATE_BLOCKS_DISPATCH', 'RUNTIME_NOT_FOUND', 'RUNTIME_TOOL_IDENTITY_CONFLICT',
  'RUNTIME_INVOCATION_LIMIT', 'RUNTIME_TOOL_APPROVAL_REQUIRED', 'RESEARCH_CANCELLED',
  'RESEARCH_SCOPE_EXPIRED', 'SOURCE_DISABLED', 'SOURCE_REVOKED', 'RUNTIME_TOOL_PROVIDER_UNKNOWN',
]);

function extractErrorCode(error: unknown): string {
  if (!error || typeof error !== 'object') return typeof error === 'string' ? error : '';
  if ('getResponse' in error && typeof error.getResponse === 'function') {
    const response = error.getResponse();
    if (typeof response === 'string') return response;
    if (isObject(response)) {
      if (typeof response.code === 'string') return response.code;
      if (typeof response.message === 'string') return response.message;
    }
  }
  if ('code' in error && typeof error.code === 'string') return error.code;
  if (error instanceof Error) return error.message;
  return '';
}

/** Fence, lease, cancellation and permission errors must halt the run rather than feed back as tool data. */
export function isControlFlowToolAbort(error: unknown, abortSignal?: AbortSignal): boolean {
  if (abortSignal?.aborted) return true;
  if (error && typeof error === 'object' && 'getStatus' in error && typeof error.getStatus === 'function') return true;
  const code = extractErrorCode(error).trim();
  if (!code) return false;
  if (CONTROL_FLOW_ABORT_CODES.has(code)) return true;
  return /^(AGENT_ARCHIVED|AGENT_SOURCE_UNAVAILABLE|AGENT_PERMISSION_|AGENT_ROSTER_|TEAM_|TOOL_ACTION_|TOOL_CAPABILITY_(DISABLED|REVOKED|REVISION_CHANGED|DATA_NOT_AUTHORIZED))/u.test(code);
}

function sanitizeDiagnostic(text: string, fallback: string): string {
  const cleaned = text.replace(/[\u0000-\u001f]+/gu, ' ').trim().slice(0, 240);
  return cleaned || fallback;
}

export function toRecoverableToolError(
  call: { id: string; toolId: string },
  outcome: { kind: 'thrown'; error: unknown } | { kind: 'result'; value: Record<string, unknown> },
): AgentToolErrorResult {
  if (outcome.kind === 'result') {
    const rawCode = typeof outcome.value.errorCode === 'string' ? outcome.value.errorCode : '';
    if (rawCode === 'RESEARCH_TIMEOUT') {
      return {
        toolCallId: call.id, toolId: call.toolId, status: 'failed',
        error: {
          code: 'TOOL_TIMEOUT',
          message: 'Read-only tool timed out before returning a result.',
          retryable: true,
          hint: 'Narrow query or try another read-only tool.',
        },
      };
    }
    if (outcome.value.status === 'unavailable') {
      return {
        toolCallId: call.id, toolId: call.toolId, status: 'failed',
        error: {
          code: 'TOOL_UNAVAILABLE',
          message: sanitizeDiagnostic(rawCode, 'Requested read-only tool or data source is unavailable.'),
          retryable: false,
          hint: 'Use another available read-only tool or record the missing item in gaps.',
        },
      };
    }
    return {
      toolCallId: call.id, toolId: call.toolId, status: 'failed',
      error: {
        code: 'TOOL_EXECUTION_FAILED',
        message: sanitizeDiagnostic(rawCode, 'Read-only tool execution failed.'),
        retryable: true,
        hint: 'Adjust tool arguments or try an alternative read-only tool.',
      },
    };
  }
  const code = extractErrorCode(outcome.error);
  const name = outcome.error instanceof Error ? outcome.error.name : '';
  const timedOut = name === 'TimeoutError'
    || ['RUNTIME_TOOL_TIMEOUT', 'RUNTIME_TOOL_TIMEOUT_OR_STOP', 'RESEARCH_TIMEOUT', 'ETIMEDOUT', 'ECONNABORTED'].includes(code)
    || /timed?\s*out/iu.test(code);
  if (timedOut) {
    return {
      toolCallId: call.id, toolId: call.toolId, status: 'failed',
      error: {
        code: 'TOOL_TIMEOUT',
        message: 'Read-only tool timed out before returning a result.',
        retryable: true,
        hint: 'Narrow query or try another read-only tool.',
      },
    };
  }
  return {
    toolCallId: call.id, toolId: call.toolId, status: 'failed',
    error: {
      code: 'TOOL_EXECUTION_FAILED',
      message: sanitizeDiagnostic(code, 'Read-only tool execution failed.'),
      retryable: true,
      hint: 'Adjust tool arguments or try another read-only tool.',
    },
  };
}

function collectReferenceIds(value: unknown, refs: {
  evidenceIds: Set<string>; versionIds: Set<string>; sourceIds: Set<string>; datasetVersionIds: Set<string>;
}, depth = 0): void {
  if (depth > 6 || !value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) collectReferenceIds(item, refs, depth + 1);
    return;
  }
  const record = value as Record<string, unknown>;
  if (typeof record.evidenceId === 'string' && record.evidenceId) refs.evidenceIds.add(record.evidenceId);
  if (Array.isArray(record.evidenceIds)) {
    for (const id of record.evidenceIds) if (typeof id === 'string' && id) refs.evidenceIds.add(id);
  }
  if (typeof record.versionId === 'string' && record.versionId) refs.versionIds.add(record.versionId);
  if (typeof record.sourceVersionId === 'string' && record.sourceVersionId) refs.versionIds.add(record.sourceVersionId);
  if (typeof record.sourceId === 'string' && record.sourceId) refs.sourceIds.add(record.sourceId);
  if (typeof record.datasetVersionId === 'string' && record.datasetVersionId) refs.datasetVersionIds.add(record.datasetVersionId);
  for (const child of Object.values(record)) collectReferenceIds(child, refs, depth + 1);
}

function compactSingleToolPayload(raw: string, toolCallId: string, toolName: string): string {
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch {
    if (raw.length <= COMPACT_SUMMARY_CHARS) return raw;
    return JSON.stringify({
      toolCallId, toolName, status: 'succeeded', compacted: true, truncated: true,
      summary: raw.slice(0, COMPACT_SUMMARY_CHARS),
    });
  }
  if (!isObject(parsed) || parsed.compacted === true) return raw;
  const refs = {
    evidenceIds: new Set<string>(),
    versionIds: new Set<string>(),
    sourceIds: new Set<string>(),
    datasetVersionIds: new Set<string>(),
  };
  collectReferenceIds(parsed, refs);
  const data = isObject(parsed.data) ? parsed.data : null;
  const summarySource = JSON.stringify(data ?? parsed);
  const summary = summarySource.slice(0, COMPACT_SUMMARY_CHARS);
  const compactedPayload: Record<string, unknown> = {
    toolCallId,
    toolName,
    status: typeof parsed.status === 'string' ? parsed.status : 'succeeded',
    asOf: typeof parsed.asOf === 'string' ? parsed.asOf : null,
    sources: Array.isArray(parsed.sources) ? parsed.sources.slice(0, 8) : [],
    ...(isObject(parsed.provenance) ? { provenance: parsed.provenance } : {}),
    ...(typeof parsed.datasetVersionId === 'string' || parsed.datasetVersionId === null
      ? { datasetVersionId: parsed.datasetVersionId } : {}),
    ...(Array.isArray(parsed.artifactRefs) ? { artifactRefs: parsed.artifactRefs } : {}),
    ...(isObject(parsed.error) ? { error: parsed.error } : {}),
    compacted: true,
    truncated: true,
    references: {
      evidenceIds: [...refs.evidenceIds].sort(),
      versionIds: [...refs.versionIds].sort(),
      sourceIds: [...refs.sourceIds].sort(),
      datasetVersionIds: [...refs.datasetVersionIds].sort(),
    },
    data: {
      ...(data && typeof data.evidenceId === 'string' ? { evidenceId: data.evidenceId } : {}),
      ...(data && Array.isArray(data.libraryReferences) ? { libraryReferences: data.libraryReferences } : {}),
      ...(data && isObject(data.libraryReference) ? { libraryReference: data.libraryReference } : {}),
      ...(data && Array.isArray(data.sourceRefs) ? { sourceRefs: data.sourceRefs } : {}),
      summary,
    },
  };
  const serialized = JSON.stringify(compactedPayload);
  return Buffer.byteLength(serialized, 'utf8') < Buffer.byteLength(raw, 'utf8') ? serialized : raw;
}

/**
 * Deterministically compacts earlier-turn tool results when message history exceeds maxBytes.
 * Frozen system/user prompts and the latest tool round remain untouched.
 */
export function compactToolMessageHistory<T extends { role: string; content: unknown }>(
  messages: readonly T[],
  maxBytes = 48_000,
): T[] {
  const cloned = JSON.parse(JSON.stringify(messages)) as T[];
  if (Buffer.byteLength(JSON.stringify(cloned), 'utf8') <= maxBytes) return cloned;
  let latestToolAssistantIndex = -1;
  for (let index = cloned.length - 1; index >= 0; index -= 1) {
    if (cloned[index].role === 'assistant' && cloned.slice(index + 1).some(item => item.role === 'tool')) {
      latestToolAssistantIndex = index;
      break;
    }
  }
  if (latestToolAssistantIndex <= 0) return cloned;
  for (let index = 0; index < latestToolAssistantIndex; index += 1) {
    if (Buffer.byteLength(JSON.stringify(cloned), 'utf8') <= maxBytes) break;
    const message = cloned[index];
    if (message.role !== 'tool' || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (!isObject(part) || part.type !== 'tool-result') continue;
      const toolCallId = typeof part.toolCallId === 'string' ? part.toolCallId : '';
      const toolName = typeof part.toolName === 'string' ? part.toolName : '';
      if (isObject(part.output) && part.output.type === 'text' && typeof part.output.value === 'string') {
        part.output.value = compactSingleToolPayload(part.output.value, toolCallId, toolName);
      }
    }
  }
  return cloned;
}

const snapshotSchema = z.strictObject({
  version: z.literal(1), datasetVersionIds: z.array(idSchema),
  datasets: z.array(z.strictObject({ datasetVersionId: idSchema, contentHash: z.string().regex(HASH) })),
  payloadHash: z.string().regex(HASH),
  payload: z.strictObject({
    holdings: z.array(z.object({ accountId: idSchema, instrumentId: idSchema, quantity: z.string().nullable() }).catchall(z.unknown())),
    cash: z.array(z.object({ accountId: idSchema, amount: z.string().nullable(), currency: z.string() }).catchall(z.unknown())),
    sourcePayloads: z.array(z.object({ datasetVersionId: idSchema }).catchall(z.unknown())),
    context: z.json().optional(),
  }),
});

export function assertFrozenInputSnapshot(value: unknown): asserts value is RuntimeFrozenInputSnapshot {
  const parsed = snapshotSchema.safeParse(value);
  if (!parsed.success) throw new Error('FROZEN_DATASET_VERSION_INVALID');
  const snapshot = parsed.data;
  const ids = snapshot.datasetVersionIds;
  const references = snapshot.datasets.map(dataset => dataset.datasetVersionId);
  const payloadIds = snapshot.payload.sourcePayloads.map(payload => payload.datasetVersionId);
  if (new Set(ids).size !== ids.length || new Set(references).size !== references.length
    || new Set(payloadIds).size !== payloadIds.length || ids.length !== references.length || ids.length !== payloadIds.length
    || ids.some(id => !references.includes(id) || !payloadIds.includes(id))) throw new Error('FROZEN_DATASET_VERSION_MISMATCH');
  if (canonicalHash(snapshot.payload) !== snapshot.payloadHash) throw new Error('FROZEN_INPUT_HASH_MISMATCH');
}

export function toAgentToolEnvelope(legacy: ResearchToolResult, input: {
  invocationId: string; observedAt: string; completedAt: string; dataAsOf: string | null;
}): AgentToolResultEnvelope {
  return { ...legacy, envelopeVersion: 1, invocationId: input.invocationId,
    datasetVersionId: null, artifactRefs: [], timing: { observedAt: input.observedAt, completedAt: input.completedAt },
    provenance: { dataAsOf: input.dataAsOf, dataAsOfBasis: null, sourceVersions: [] }, usage: null,
    coverage: { status: legacy.status === 'partial' || legacy.truncated ? 'partial' : 'unknown',
      totalRows: null, returnedRows: 0, sampleSize: 0, missing: [] } };
}

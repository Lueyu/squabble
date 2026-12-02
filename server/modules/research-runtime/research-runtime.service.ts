import { registeredPrompt } from '../research-core/prompt-registry';
import { Inject, Injectable, Optional } from '@nestjs/common';
import type { ModelMessage } from 'ai';
import type { AgentToolDescriptor, AgentToolErrorResult, AgentToolScope } from '../../../shared/agent-tooling.interface';
import type { RuntimeFrozenInputSnapshot, RuntimeToolCall } from '../../../shared/research-runtime.interface';
import { ModelStepService } from '../research-core/model-step.service';
import { modelStepResponseError, ModelStepTransportError, type ModelStepPort, type ModelStepRequest, type ModelStepResult, type ModelStepUsage } from '../research-core/model-step.interface';
import { RuntimeJournalService } from './runtime-journal.service';
import { RuntimeInvocationsService, RuntimeInvocationUnknownError } from './runtime-invocations.service';
import type { RuntimeInvocationHooks } from './runtime-invocations.service';
import {
  assertFrozenInputSnapshot, canonicalHash, compactToolMessageHistory,
  formatToolArgumentValidationError, isControlFlowToolAbort, parseJsonAction,
  planToolBatch, validateAgentToolDescriptor,
} from './runtime-contract';
import { runtimeLimits } from './runtime-limits';

type RuntimeTx = Parameters<Parameters<import('../../common/platform').PostgresJsDatabase['transaction']>[0]>[0];
export interface RuntimeLoopPorts {
  dispatch: {
    reserve(tx: RuntimeTx, input: { owner: string; runId: string; dispatchKey: string; requestHash: string;
      model: string; request: ModelStepRequest }): Promise<{ budgetId: string }>;
    settle(owner: string, budgetId: string, usage: ModelStepUsage | null, failed?: boolean): Promise<void>;
  };
  assertScope(scope: AgentToolScope, stage: 'model' | 'tool' | 'accept', descriptor?: AgentToolDescriptor): Promise<void>;
  shouldContinue(scope: AgentToolScope): Promise<boolean>;
  tools: { invoke(descriptor: AgentToolDescriptor, args: Record<string, unknown>, scope: AgentToolScope,
    invocationId: string, signal?: AbortSignal): Promise<unknown>; receipts?: RuntimeInvocationHooks };
  approvals: { park(input: { owner: string; runId: string; stepId: string; scope: AgentToolScope;
    calls: RuntimeToolCall[]; catalog: ModelStepRequest['catalog'] }): Promise<{
      status: 'waiting_approval' | 'completed'; results: Array<{ call: RuntimeToolCall; result: unknown }>;
    }> };
}
export interface RuntimeExecuteInput {
  owner: string; runId: string; modelRequest: ModelStepRequest; scope: AgentToolScope;
  /** Exact turn/evidence parser. Allows at most one bounded in-budget repair step when steps remain. */
  streamObserver?: import('../research-core/model-step.interface').ModelStreamObserver;
  validateFinal(text: string, scope: AgentToolScope): Promise<void>;
}
export interface RuntimeExecuteResult { status: string; text?: string; code?: string }

const FINAL_CONVERGENCE_PROMPT = registeredPrompt('runtime.final-convergence').template;

function clone<T>(value: T): T { return JSON.parse(JSON.stringify(value)) as T; }
function validateArguments(descriptor: AgentToolDescriptor, args: Record<string, unknown>): string | null {
  const error = formatToolArgumentValidationError(descriptor, args);
  return error ? error.message : null;
}
function sanitizeFinalValidationReason(error: unknown): string {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : 'MODEL_FINAL_INVALID';
  const cleaned = message.replace(/[\u0000-\u001f]+/gu, ' ').trim().slice(0, 240);
  return cleaned || 'MODEL_FINAL_INVALID';
}
function buildFinalRepairPrompt(reason: string, jsonActionMode: boolean): string {
  const base = `Final output validation failed (${reason}). Return a corrected final response strictly matching the required schema and citing only verified evidence IDs from this session (do not repeat invalid citations or invent facts).`;
  return jsonActionMode ? `${base} Wrap the response as {"type":"final","text":"..."}.` : base;
}

/** The sole owner of model/tool iteration. Saved receipts are inputs, never new send permissions. */
@Injectable()
export class ResearchRuntimeService {
  constructor(private readonly journal: RuntimeJournalService,
    @Inject(ModelStepService) private readonly model: ModelStepPort,
    private readonly invocations: RuntimeInvocationsService,
    @Optional() @Inject('RUNTIME_LOOP_PORTS') private readonly ports?: RuntimeLoopPorts) {}

  initialRequest(request: ModelStepRequest, frozenInput: unknown): ModelStepRequest {
    assertFrozenInputSnapshot(frozenInput);
    const complete = clone(request);
    const frozenMessage: ModelMessage = { role: 'system', content: registeredPrompt('runtime.frozen-input').template.replace('${payload}', () => JSON.stringify(frozenInput.payload)) };
    if (complete.prefixPackingVersion !== undefined && complete.prefixPackingVersion !== 'static-first@1') {
      throw new Error('RUNTIME_PREFIX_PACKING_VERSION_UNSUPPORTED');
    }
    if (complete.prefixPackingVersion === 'static-first@1' || complete.promptPrefixVersion === 1) {
      complete.promptVersion ??= registeredPrompt('runtime.frozen-input').promptVersion;
      complete.messages = [...complete.messages.filter(message => message.role === 'system'), frozenMessage,
        ...complete.messages.filter(message => message.role !== 'system')];
    } else {
      // Saved pre-W2 requests retain their exact layout without an invented historical stamp.
      complete.messages = [frozenMessage, ...complete.messages];
    }
    return complete;
  }

  private async guard(scope: AgentToolScope, stage: 'model' | 'tool' | 'accept', descriptor?: AgentToolDescriptor): Promise<boolean> {
    if (!this.ports) throw new Error('RUNTIME_PORTS_UNAVAILABLE');
    const run = await this.journal.read(scope.owner, scope.runId);
    if (run.cancelRequested || ['cancelled', 'cancelling', 'settled_unknown', 'accepted', 'provider_unknown'].includes(run.state)) return false;
    if (!await this.ports.shouldContinue(scope)) {
      await this.journal.cancel(scope.owner, scope.runId);
      return false;
    }
    await this.ports.assertScope(scope, stage, descriptor);
    return true;
  }

  private feedback(stepId: string, ordinal: number, code: AgentToolErrorResult['error']['code'], call?: RuntimeToolCall): AgentToolErrorResult {
    return { toolCallId: call?.id ?? `feedback-${stepId}-${ordinal}`, toolId: call?.toolId ?? null,
      status: 'failed', error: { code, message: code, retryable: false } };
  }

  private actions(response: ModelStepResult, request: ModelStepRequest, stepId: string, maxCalls: number,
    priorIds: Set<string>): { calls: RuntimeToolCall[]; errors: AgentToolErrorResult[]; text: string } {
    if (request.jsonActionMode) {
      const parsed = parseJsonAction(response.text, { stepId, catalog: request.catalog.descriptors,
        maxToolCalls: maxCalls, validateArguments });
      if (parsed.toolCalls.some(call => priorIds.has(call.id))) {
        return { calls: [], errors: [this.feedback(stepId, 0, 'DUPLICATE_TOOL_CALL')], text: parsed.text };
      }
      return { calls: parsed.toolCalls, errors: parsed.toolResults.map((error, ordinal) =>
        priorIds.has(error.toolCallId) ? { ...error, toolCallId: `feedback-${stepId}-${ordinal}` } : error), text: parsed.text };
    }
    if (response.toolCalls.length > maxCalls) return { calls: [], errors: [this.feedback(stepId, 0, 'TOOL_CALL_LIMIT')], text: response.text };
    const ids = response.toolCalls.map(call => call.id);
    if (new Set(ids).size !== ids.length || ids.some(id => priorIds.has(id))) {
      return { calls: [], errors: [this.feedback(stepId, 0, 'DUPLICATE_TOOL_CALL')], text: response.text };
    }
    const calls: RuntimeToolCall[] = [], errors: AgentToolErrorResult[] = [];
    response.toolCalls.forEach((call, ordinal) => {
      if (typeof call.id !== 'string' || !call.id.trim() || call.id.length > 160 || /[\u0000-\u001f]/u.test(call.id)) {
        errors.push(this.feedback(stepId, ordinal, 'INVALID_ACTION_SCHEMA'));
        return;
      }
      const descriptor = request.catalog.descriptors.find(tool => tool.id === call.toolId);
      if (!descriptor) errors.push(this.feedback(stepId, ordinal, 'UNKNOWN_TOOL', call));
      else {
        const validation = formatToolArgumentValidationError(descriptor, call.arguments, Boolean(call.invalid));
        if (call.invalid || validation) {
          errors.push({
            toolCallId: call.id,
            toolId: call.toolId,
            status: 'failed',
            error: {
              code: 'INVALID_TOOL_ARGUMENTS',
              message: validation?.message ?? 'INVALID_TOOL_ARGUMENTS',
              retryable: false,
              ...(validation?.hint ? { hint: validation.hint } : {}),
              ...(validation?.issues.length ? { issues: validation.issues } : {}),
            },
          });
        } else {
          calls.push(call);
        }
      }
    });
    return { calls, errors, text: response.text };
  }

  private appendFinalRepair(messages: ModelMessage[], text: string, reason: string, jsonActionMode: boolean): void {
    if (text) messages.push({ role: 'assistant', content: text });
    messages.push({ role: 'user', content: buildFinalRepairPrompt(reason, jsonActionMode) });
  }

  private appendAssistant(messages: ModelMessage[], text: string, calls: RuntimeToolCall[], errors: AgentToolErrorResult[],
    catalog: ModelStepRequest['catalog']): void {
    const alias = (id: string): string => Object.keys(catalog.aliases).find(name => catalog.aliases[name] === id) ?? 'runtime_feedback';
    messages.push({ role: 'assistant', content: [
      ...(text ? [{ type: 'text' as const, text }] : []),
      ...calls.map(call => ({ type: 'tool-call' as const, toolCallId: call.id, toolName: alias(call.toolId), input: call.arguments })),
      ...errors.map(error => ({ type: 'tool-call' as const, toolCallId: error.toolCallId,
        toolName: alias(error.toolId ?? ''), input: {} })),
    ] });
    for (const error of errors) this.appendResult(messages, error.toolCallId, alias(error.toolId ?? ''), error);
  }

  private appendResult(messages: ModelMessage[], id: string, name: string, output: unknown): void {
    messages.push({ role: 'tool', content: [{ type: 'tool-result', toolCallId: id, toolName: name,
      output: { type: 'text', value: JSON.stringify(output) } }] });
  }

  async execute(input: RuntimeExecuteInput): Promise<RuntimeExecuteResult> {
    if (!this.ports) throw new Error('RUNTIME_PORTS_UNAVAILABLE');
    if (input.owner !== input.scope.owner || input.runId !== input.scope.runId
      || input.modelRequest.owner !== input.owner) throw new Error('RUNTIME_SCOPE_MISMATCH');
    let run = await this.journal.read(input.owner, input.runId);
    if (run.identity.sessionId !== input.scope.sessionId || run.identity.revision !== input.scope.revision) {
      throw new Error('RUNTIME_SCOPE_MISMATCH');
    }
    const limits = runtimeLimits(run.policy);
    const frozen = run.frozenInput as RuntimeFrozenInputSnapshot;
    if (canonicalHash(frozen) !== run.frozenInputHash) throw new Error('RUNTIME_FROZEN_INPUT_CHANGED');
    const request = this.initialRequest(input.modelRequest, frozen);
    request.catalog.descriptors.forEach(validateAgentToolDescriptor);
    if (run.state === 'accepted') {
      const last = run.steps.at(-1);
      const saved = last ? await this.journal.response(input.owner, input.runId, last.id) as ModelStepResult : null;
      await this.ports.assertScope(input.scope, 'accept');
      const code = saved ? modelStepResponseError(saved) : 'MODEL_RESPONSE_INVALID';
      if (code) return { status: 'failed', code };
      const text = this.actions(saved, request, last.id, limits.maxToolCallsPerStep, new Set()).text;
      await input.validateFinal(text, input.scope);
      return { status: 'accepted', text };
    }
    const claim = await this.journal.claim(input.owner, input.runId);
    if (!claim) return { status: (await this.journal.read(input.owner, input.runId)).state };
    const scope = { ...clone(input.scope), leaseToken: claim.token };
    const abort = new AbortController();
    const timer = setInterval(() => {
      void this.journal.heartbeat(input.owner, input.runId, claim.token)
        .then(async () => { if (!await this.guard(scope, 'model')) abort.abort(); })
        .catch(() => abort.abort());
    }, 20_000);
    timer.unref();
    let checking = false;
    const cancelTimer = setInterval(() => {
      if (checking || abort.signal.aborted) return;
      checking = true;
      void this.journal.read(input.owner, input.runId).then(async current => {
        if (current.cancelRequested || ['cancelled', 'cancelling', 'provider_unknown', 'settled_unknown'].includes(current.state)
          || !await this.ports.shouldContinue(scope)) abort.abort();
      }, () => abort.abort()).catch(() => abort.abort())
        .finally(() => { checking = false; });
    }, 500);
    cancelTimer.unref();
    const priorIds = new Set<string>();
    let repairsUsed = 0;
    const maxFinalRepairs = typeof run.policy.maxFinalRepairs === 'number' && Number.isSafeInteger(run.policy.maxFinalRepairs)
      ? Math.min(1, Math.max(0, run.policy.maxFinalRepairs)) : 1;
    try {
      for (let index = 0; index < limits.maxSteps; index += 1) {
        const guardStart = performance.now();
        if (!await this.guard(scope, 'model')) return { status: (await this.journal.read(input.owner, input.runId)).state };
        const assemblyStart = performance.now();
        let guardMs = assemblyStart - guardStart;
        const stepRequest = clone(request);
        stepRequest.messages = compactToolMessageHistory(stepRequest.messages, limits.maxMessageHistoryBytes);
        const forceFinal = limits.maxSteps >= 2 && index === limits.maxSteps - 1
          && (priorIds.size > 0 || repairsUsed > 0) && run.policy.purpose !== 'capability_probe';
        if (forceFinal) {
          stepRequest.toolChoice = 'none';
          stepRequest.promptVersions = [...new Set([...(stepRequest.promptVersions ?? []), ...(stepRequest.promptVersion ? [stepRequest.promptVersion] : [])])];
          stepRequest.promptVersion = registeredPrompt('runtime.final-convergence').promptVersion;
          stepRequest.messages = [...stepRequest.messages, { role: 'user', content: FINAL_CONVERGENCE_PROMPT }];
        }
        const assembleMs = performance.now() - assemblyStart;
        const existing = (await this.journal.read(input.owner, input.runId)).steps[index];
        if (existing && !input.modelRequest.promptVersion && existing.requestHash !== canonicalHash(stepRequest)) {
          // Legacy receipts were hashed before prompt stamps existed. Only exact content can replay;
          // an explicitly versioned request can never downgrade to this compatibility path.
          const legacyRequest = clone(stepRequest);
          delete legacyRequest.promptVersion;
          delete legacyRequest.promptVersions;
          if (existing.requestHash === canonicalHash(legacyRequest)) {
            delete stepRequest.promptVersion;
            delete stepRequest.promptVersions;
          }
        }
        if (existing && (existing.model !== request.model || existing.requestHash !== canonicalHash(stepRequest))) {
          throw new Error('RUNTIME_REQUEST_CONFLICT');
        }
        const { step, fresh } = existing ? { step: existing, fresh: false }
          : await this.journal.beginStep(input.owner, input.runId, claim.token,
            { index, model: request.model, request: stepRequest },
            async (tx, identity) => this.ports!.dispatch.reserve(tx, { ...identity, owner: input.owner,
              runId: input.runId, model: request.model, request: stepRequest }));
        let response: ModelStepResult;
        if (!fresh) {
          if (step.state === 'failed') {
            const savedCode = await this.journal.stepEventCode(input.owner, input.runId, step.id, 'run_failed');
            return { status: 'failed', code: savedCode ?? 'MODEL_BAD_REQUEST' };
          }
          if (!step.responseEnc) {
            await this.journal.markUnknown(input.owner, input.runId, claim.token, 'MODEL_RECEIPT_UNRESOLVED');
            return { status: 'provider_unknown' };
          }
          response = await this.journal.response(input.owner, input.runId, step.id) as ModelStepResult;
        } else {
          const dispatchGuard = performance.now();
          if (!await this.guard(scope, 'model') || abort.signal.aborted) {
            await this.journal.markUnknown(input.owner, input.runId, claim.token, 'STOPPED_BEFORE_MODEL_SEND');
            return { status: 'provider_unknown' };
          }
          guardMs += performance.now() - dispatchGuard;
          const identity = run.identity;
          const context = typeof identity.cycleId === 'string' && typeof identity.memberId === 'string'
            ? { stepId: step.id, guardMs, assembleMs, promptVersion: stepRequest.promptVersion, identity: {
              sessionId: scope.sessionId, revision: scope.revision, cycleId: identity.cycleId, memberId: identity.memberId,
              taskId: typeof identity.taskId === 'string' ? identity.taskId : undefined,
              attemptId: typeof identity.attemptId === 'string' ? identity.attemptId : undefined,
            } } : undefined;
          try { response = input.streamObserver && this.model.stream
            ? await this.model.stream(stepRequest, abort.signal, { context,
              outputTokenBasis: input.streamObserver?.outputTokenBasis,
              onText: async text => {
                abort.signal.throwIfAborted();
                return input.streamObserver?.onText?.(text);
              }, onTiming: input.streamObserver?.onTiming, flush: input.streamObserver?.flush, reset: input.streamObserver?.reset,
            })
            : await this.model.generate(stepRequest, abort.signal, context); }
          catch (error) {
            if (error instanceof ModelStepTransportError && error.kind !== 'transport_unknown') {
              if (step.budgetId) {
                await this.ports.dispatch.settle(input.owner, step.budgetId,
                  { inputTokens: 0, outputTokens: 0, totalTokens: 0 }, true);
              }
              await this.journal.failStep(input.owner, input.runId, step.id, claim.token, error.code);
              return { status: 'failed', code: error.code };
            }
            if (input.streamObserver && this.model.stream && step.budgetId) {
              await this.ports.dispatch.settle(input.owner, step.budgetId, null, true);
            }
            await this.journal.markUnknown(input.owner, input.runId, claim.token, 'MODEL_TRANSPORT_UNKNOWN');
            return { status: 'provider_unknown' };
          }
          await this.journal.receive(input.owner, input.runId, step.id, response);
        }
        // Reconcile saved output after a crash between response persistence and billing settlement.
        if (step.budgetId) await this.ports.dispatch.settle(input.owner, step.budgetId, response.usage);
        if (!await this.guard(scope, 'model')) return { status: (await this.journal.read(input.owner, input.runId)).state };
        const code = modelStepResponseError(response);
        if (code) {
          await this.journal.failStep(input.owner, input.runId, step.id, claim.token, code, 'received');
          return { status: 'failed', code };
        }
        const action = this.actions(response, request, step.id, limits.maxToolCallsPerStep, priorIds);
        const final = !action.calls.length && !action.errors.length;
        if (final) {
          if (step.state === 'parse_repaired') {
            const savedReason = await this.journal.stepEventCode(input.owner, input.runId, step.id, 'parse_failed') ?? 'MODEL_FINAL_INVALID';
            repairsUsed += 1;
            this.appendFinalRepair(request.messages, action.text, savedReason, Boolean(request.jsonActionMode));
            run = await this.journal.read(input.owner, input.runId);
            continue;
          }
          let finalInvalidReason: string | null = null;
          if (!action.text.trim()) finalInvalidReason = 'EMPTY_FINAL_RESPONSE';
          else {
            try { await input.validateFinal(action.text, scope); }
            catch (error) {
              if (isControlFlowToolAbort(error, abort.signal)) throw error;
              finalInvalidReason = sanitizeFinalValidationReason(error);
            }
          }
          if (finalInvalidReason !== null) {
            if (repairsUsed < maxFinalRepairs && index < limits.maxSteps - 1) {
              await this.journal.recordParse(input.owner, input.runId, step.id, false, finalInvalidReason,
                { leaseToken: claim.token, parserVersion: 'controlled-loop-v1', repairScheduled: true });
              repairsUsed += 1;
              this.appendFinalRepair(request.messages, action.text, finalInvalidReason, Boolean(request.jsonActionMode));
              run = await this.journal.read(input.owner, input.runId);
              continue;
            }
            await this.journal.recordParse(input.owner, input.runId, step.id, false, 'MODEL_FINAL_INVALID',
              { leaseToken: claim.token, parserVersion: 'controlled-loop-v1' });
            return { status: 'failed', code: 'MODEL_FINAL_INVALID' };
          }
        }
        if (step.state !== 'parsed') await this.journal.recordParse(input.owner, input.runId, step.id, true, null,
          { leaseToken: claim.token, parserVersion: 'controlled-loop-v1' });
        if (forceFinal && !final) {
          await this.journal.fail(input.owner, input.runId, claim.token, 'RUNTIME_STEP_LIMIT');
          return { status: 'failed', code: 'RUNTIME_STEP_LIMIT' };
        }
        this.appendAssistant(request.messages, action.text, action.calls, action.errors, request.catalog);
        [...action.calls.map(call => call.id), ...action.errors.map(error => error.toolCallId)].forEach(id => priorIds.add(id));
        if (final) {
          if (!await this.guard(scope, 'accept')) return { status: (await this.journal.read(input.owner, input.runId)).state };
          await this.journal.accept(input.owner, input.runId, claim.token);
          return { status: 'accepted', text: action.text };
        }
        let outputs: Map<string, unknown>;
        try {
          outputs = await this.invocations.resolveStep(
            input.owner, input.runId, step.id, action.calls, request.catalog.descriptors, this.ports.tools.receipts,
          );
        } catch (error) {
          if (!(error instanceof RuntimeInvocationUnknownError)) throw error;
          await this.journal.markUnknown(input.owner, input.runId, claim.token, 'TOOL_RECEIPT_UNRESOLVED');
          return { status: 'provider_unknown' };
        }
        const batchPlan = planToolBatch(action.calls.map(call => ({
          toolCallId: call.id,
          toolId: call.toolId,
          effect: request.catalog.descriptors.find(tool => tool.id === call.toolId)!.effect,
        })), [...outputs.keys()]);
        const reads = action.calls.filter(call => request.catalog.descriptors.find(tool => tool.id === call.toolId)?.effect !== 'external_write');
        const writes = action.calls.filter(call => !reads.includes(call));
        const remaining = batchPlan.executable.map(planned => action.calls.find(call => call.id === planned.toolCallId)!);
        const parkedWrites = batchPlan.parkedWrites.map(planned => action.calls.find(call => call.id === planned.toolCallId)!);
        while (remaining.length) {
          const batch: RuntimeToolCall[] = [], connections = new Set<string>();
          for (const call of remaining) {
            const descriptor = request.catalog.descriptors.find(tool => tool.id === call.toolId)!;
            const connection = descriptor.connectionId ?? `builtin:${descriptor.id}`;
            if (connections.has(connection)) continue;
            batch.push(call); connections.add(connection);
            if (batch.length === 2) break;
          }
          const completed = await Promise.allSettled(batch.map(async call => {
            const descriptor = request.catalog.descriptors.find(tool => tool.id === call.toolId)!;
            if (!await this.guard(scope, 'tool', descriptor) || abort.signal.aborted) throw new Error('RUNTIME_STOPPED');
            const saved = await this.invocations.execute({ owner: input.owner, runId: input.runId, stepId: step.id,
              leaseToken: claim.token, descriptor, call, abortSignal: abort.signal }, async invocationId => {
              if (!await this.guard(scope, 'tool', descriptor) || abort.signal.aborted) throw new Error('RUNTIME_STOPPED');
              const timeoutSignal = AbortSignal.timeout(descriptor.timeoutMs);
              const signal = AbortSignal.any([abort.signal, timeoutSignal]);
              return Promise.race([
                this.ports!.tools.invoke(descriptor, call.arguments, scope, invocationId, signal),
                new Promise<never>((_resolve, reject) => signal.addEventListener('abort',
                  () => reject(new Error(abort.signal.aborted ? 'RUNTIME_STOPPED' : 'RUNTIME_TOOL_TIMEOUT')), { once: true })),
              ]);
            }, this.ports!.tools.receipts);
            outputs.set(call.id, saved.result);
          }));
          const failure = completed.find(item => item.status === 'rejected');
          if (failure?.status === 'rejected') {
            if (failure.reason instanceof RuntimeInvocationUnknownError) {
              await this.journal.markUnknown(input.owner, input.runId, claim.token, 'TOOL_RECEIPT_UNRESOLVED');
              return { status: 'provider_unknown' };
            }
            throw failure.reason;
          }
          for (const call of batch) remaining.splice(remaining.indexOf(call), 1);
        }
        for (const call of reads) {
          const alias = Object.keys(request.catalog.aliases).find(name => request.catalog.aliases[name] === call.toolId)!;
          this.appendResult(request.messages, call.id, alias, outputs.get(call.id));
        }
        if (parkedWrites.length) {
          for (const call of parkedWrites) {
            const descriptor = request.catalog.descriptors.find(tool => tool.id === call.toolId)!;
            if (!await this.guard(scope, 'tool', descriptor)) return { status: (await this.journal.read(input.owner, input.runId)).state };
          }
          let approval: Awaited<ReturnType<RuntimeLoopPorts['approvals']['park']>>;
          try {
            approval = await this.ports.approvals.park({ owner: input.owner, runId: input.runId, stepId: step.id,
              scope, calls: parkedWrites, catalog: request.catalog });
          } catch (error) {
            if (error instanceof RuntimeInvocationUnknownError) {
              await this.journal.markUnknown(input.owner, input.runId, claim.token, 'TOOL_RECEIPT_UNRESOLVED');
              return { status: 'provider_unknown' };
            }
            throw error;
          }
          if (approval.status === 'waiting_approval') {
            await this.journal.parkApproval(input.owner, input.runId, claim.token);
            return { status: 'waiting_approval' };
          }
          if (approval.results.length !== parkedWrites.length
            || new Set(approval.results.map(item => item.call.id)).size !== parkedWrites.length
            || approval.results.some(item => !parkedWrites.some(call => canonicalHash(call) === canonicalHash(item.call)))) {
            await this.journal.fail(input.owner, input.runId, claim.token, 'RUNTIME_APPROVAL_RESULT_INVALID');
            return { status: 'failed', code: 'RUNTIME_APPROVAL_RESULT_INVALID' };
          }
          for (const item of approval.results) outputs.set(item.call.id, item.result);
        }
        for (const call of writes) {
          const alias = Object.keys(request.catalog.aliases).find(name => request.catalog.aliases[name] === call.toolId)!;
          this.appendResult(request.messages, call.id, alias, outputs.get(call.id));
        }
        run = await this.journal.read(input.owner, input.runId);
      }
      await this.journal.fail(input.owner, input.runId, claim.token, 'RUNTIME_STEP_LIMIT');
      return { status: 'failed', code: 'RUNTIME_STEP_LIMIT' };
    } catch {
      await this.journal.fail(input.owner, input.runId, claim.token, 'RUNTIME_SCOPE_OR_EXECUTION_FAILED');
      return { status: (await this.journal.read(input.owner, input.runId)).state, code: 'RUNTIME_SCOPE_OR_EXECUTION_FAILED' };
    } finally {
      clearInterval(timer);
      clearInterval(cancelTimer);
      try { await this.journal.release(input.owner, input.runId, claim.token); }
      catch (error) {
        // A replacement lease owns cleanup; do not hide the original execution result.
        if (!(error instanceof Error) || error.message !== 'RUNTIME_LEASE_EXPIRED') throw error;
      }
    }
  }
}

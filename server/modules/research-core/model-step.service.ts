import { Inject, Injectable, Optional } from '@nestjs/common';
import { captureTelemetry, TelemetryCaptureService } from '../telemetry/telemetry-capture.service';
import type { StreamTiming } from './model-stream';
import { ModelStepTransportError } from './model-step.interface';
import { SettingsService } from '../settings/settings.service';
import type { ResolvedLlmConfig } from '../settings/settings.service';
import { canonicalHash } from '../../common/agent-contract';
import { AiSdkModelAdapter } from './ai-sdk-model.adapter';
import type { ModelStepPort, ModelStepRequest, ModelStepResult, ModelStreamObserver, StepObservation } from './model-step.interface';

/** Credentials are resolved server-side immediately before the one authorized send. */
@Injectable()
export class ModelStepService implements ModelStepPort {
  constructor(@Inject(SettingsService) private readonly settings: Pick<SettingsService, 'getLlmConfig'>,
    private readonly adapter: AiSdkModelAdapter, @Optional() private readonly telemetry?: TelemetryCaptureService) {}

  private fingerprint(connection: ResolvedLlmConfig): string {
    return canonicalHash({ baseUrl: connection.baseUrl, fastModel: connection.fastModel,
      slowModel: connection.slowModel, source: connection.source, credentialFingerprint: canonicalHash(connection.apiKey) });
  }

  async resolve(owner: string, connectionId: string | undefined, tier: 'fast' | 'slow'): Promise<{
    model: string; connectionId: string; connectionConfigHash: string; prefixPackingVersion: 'static-first@1';
  }> {
    const connection = await this.settings.getLlmConfig(owner, connectionId || undefined);
    if (!connection) throw new Error('MODEL_CONNECTION_UNAVAILABLE');
    return { prefixPackingVersion: 'static-first@1', model: tier === 'fast' ? connection.fastModel : connection.slowModel,
      connectionId: connectionId ?? '', connectionConfigHash: this.fingerprint(connection) };
  }

  stream(request: ModelStepRequest, signal?: AbortSignal, observer: ModelStreamObserver = {}): Promise<ModelStepResult> {
    return this.executeStep(request, signal, observer.context, observer);
  }

  generate(request: ModelStepRequest, signal?: AbortSignal, context?: StepObservation): Promise<ModelStepResult> {
    return this.executeStep(request, signal, context);
  }

  private async executeStep(request: ModelStepRequest, signal?: AbortSignal, context?: StepObservation,
    observer?: ModelStreamObserver): Promise<ModelStepResult> {
    if (!request.connectionConfigHash) throw new Error('MODEL_CONNECTION_SNAPSHOT_REQUIRED');
    const connection = await this.settings.getLlmConfig(request.owner, request.connectionId || undefined);
    if (!connection) throw new Error('MODEL_CONNECTION_UNAVAILABLE');
    if (this.fingerprint(connection) !== request.connectionConfigHash) throw new Error('MODEL_CONNECTION_CHANGED');

    const startedAt = new Date();
    const start = performance.now();
    let timing: StreamTiming | undefined;
    let result: ModelStepResult | undefined;
    let failure: ModelStepTransportError | undefined;
    try {
      result = observer ? await this.adapter.stream(request, connection, signal, { ...observer,
        onTiming: sample => { timing = sample; observer.onTiming?.(sample); } })
        : await this.adapter.generate(request, connection, signal);
      return result;
    } catch (error) {
      if (error instanceof ModelStepTransportError) failure = error;
      throw error;
    } finally {
      if (context) {
        const { identity, stepId, guardMs, assembleMs } = context;
        captureTelemetry(this.telemetry, request.owner, {
          id: 'runtime-step:' + stepId, parentId: identity.attemptId ? 'workflow:' + identity.attemptId : null,
          runId: ['research', identity.sessionId, identity.revision, identity.cycleId].join(':'),
          sourceId: identity.taskId ?? identity.sessionId, sessionId: identity.sessionId, revision: identity.revision,
          kind: 'model', name: 'model-attempt', title: 'Model call', scene: 'analysis',
          status: result ? 'completed' : failure && failure.kind !== 'transport_unknown' ? 'failed' : 'unknown',
          agentId: identity.memberId, agentName: null, provider: new URL(connection.baseUrl).origin,
          model: result?.reportedModel ?? null, configuredModel: request.model, executionMode: 'api',
          startedAt: startedAt.toISOString(), completedAt: new Date().toISOString(), durationMs: null,
          queueMs: timing?.queueMs ?? null, guardMs, assembleMs, promptVersion: request.promptVersion ?? null, ttftMs: timing?.ttftMs ?? null, tpotMs: timing?.tpotMs ?? null,
          totalMs: performance.now() - start, retryCount: timing?.retryCount ?? null,
          inputTokens: result?.usage?.inputTokens ?? null, outputTokens: result?.usage?.outputTokens ?? null,
          totalTokens: result?.usage?.totalTokens ?? null, cachedInputTokens: result?.usage?.cachedInputTokens ?? null,
          estimatedCostUsd: null, errorCode: result ? null : failure?.code ?? 'MODEL_TRANSPORT_UNKNOWN', attempt: 1, traceId: null,
        });
      }
    }
  }
}

import { metrics } from '@opentelemetry/api';
import type { TelemetrySpanRecord } from '../../../shared/telemetry.interface';

const meter = metrics.getMeter('squabble.gateway');
const duration = meter.createHistogram('gen_ai.client.operation.duration', { unit: 's' });
const firstChunk = meter.createHistogram('gen_ai.client.operation.time_to_first_chunk', { unit: 's' });
const tokens = meter.createHistogram('gen_ai.client.token.usage', { unit: '{token}' });

export function recordGatewayMetrics(span: TelemetrySpanRecord): void {
  if (span.kind !== 'model' || !span.completedAt) return;
  const attributes = { 'gen_ai.operation.name': 'chat', 'gen_ai.provider.name': span.provider ?? 'unknown',
    'gen_ai.response.model': span.model ?? 'unknown' };
  if (span.totalMs != null) duration.record(span.totalMs / 1000, attributes);
  if (span.ttftMs != null) firstChunk.record(span.ttftMs / 1000, attributes);
  if (span.inputTokens != null) tokens.record(span.inputTokens, { ...attributes, 'gen_ai.token.type': 'input' });
  if (span.outputTokens != null) tokens.record(span.outputTokens, { ...attributes, 'gen_ai.token.type': 'output' });
}

import { and, eq, or, sql, type SQL } from 'drizzle-orm';
import type { GatewayModelMetrics } from '../../../shared/telemetry.interface';
import type { PostgresJsDatabase } from '../../common/platform';
import { telemetrySpans as spans } from '../../database/telemetry.schema';

export async function aggregateGatewayStages(db: Pick<PostgresJsDatabase, 'execute'>, visibility: SQL): Promise<GatewayModelMetrics[]> {
  const stages = { queue: spans.queueMs, guard: spans.guardMs, assemble: spans.assembleMs,
    ttft: spans.ttftMs, tpot: spans.tpotMs, total: spans.totalMs };
  const summaries = Object.entries(stages).map(([stage, column]) => {
    const distribution = sql`percentile_cont(array[0.5, 0.95, 0.99]) within group (order by ${column})`;
    return sql`${stage}::text, jsonb_build_object('count', count(${column}), 'p50', (${distribution})[1],
      'p95', (${distribution})[2], 'p99', (${distribution})[3])`;
  });
  const attempts = eq(spans.kind, 'model');
  const schemas = eq(spans.name, 'model-schema-validation');
  const rows = await db.execute<GatewayModelMetrics & Record<string, unknown>>(sql`
    select ${spans.provider} as provider, ${spans.model} as model,
      count(*) filter (where ${attempts})::int as attempts,
      count(*) filter (where ${schemas})::int as "schemaChecks",
      count(*) filter (where ${schemas} and ${spans.errorCode}='LLM_INVALID_JSON')::int as "invalidJson",
      (count(*) filter (where ${schemas} and ${spans.errorCode}='LLM_INVALID_JSON'))::float8
        / nullif(count(*) filter (where ${schemas}), 0) as "invalidJsonRate",
      jsonb_build_object(${sql.join(summaries, sql`, `)}) as stages
    from ${spans}
    where ${and(visibility, or(attempts, schemas))} and ${spans.completedAt} is not null
    group by ${spans.provider}, ${spans.model}
    order by provider nulls last, model nulls last`);
  return [...rows];
}

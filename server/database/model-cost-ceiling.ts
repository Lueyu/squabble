import { ConflictException } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import type { TeamDatabase } from './team-context';

/** The current reservation must already be visible in this transaction before dispatch. */
export async function assertModelCostCeiling(tx: TeamDatabase, owner: string, taskId: string,
  ceiling: string, frozenRates: { inputUsdPerMillion: string | null; outputUsdPerMillion: string | null }) {
  const costs = await tx.execute(sql`SELECT
    EXISTS(SELECT 1 FROM llm_budget_usage u WHERE u.owner=o.owner AND u.task_id=${taskId} AND u.cost_usd IS NULL) AS unknown,
    s.input_usd_per_million IS DISTINCT FROM ${frozenRates.inputUsdPerMillion}::numeric
      OR s.output_usd_per_million IS DISTINCT FROM ${frozenRates.outputUsdPerMillion}::numeric AS rates_changed,
    coalesce((SELECT sum(u.cost_usd) FROM llm_budget_usage u
      WHERE u.owner=o.owner AND u.task_id=${taskId}),0) > ${ceiling}::numeric AS blocked
    FROM (SELECT ${owner}::uuid AS owner) o LEFT JOIN llm_budget_settings s ON s.owner=o.owner`);
  if (costs[0]?.unknown !== false || costs[0]?.blocked === true || costs[0]?.rates_changed === true) {
    throw new ConflictException('TEAM_BUDGET_BLOCKED');
  }
}

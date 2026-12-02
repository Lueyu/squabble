import { and, eq, inArray } from 'drizzle-orm';
import { modelConnections } from '../../database/model-connections.schema';
import type { TeamDatabase } from '../../database/team-context';
import type { TeamRole } from '../../../shared/team-workspace.interface';
import { resolveModelPricing } from '../llm-budget/llm-budget.rules';

/** All selected models must be priced before a monetary ceiling can be authorized. */
export function teamModelPricing(roles: TeamRole[], settings?: {
  inputUsdPerMillion: string | null; outputUsdPerMillion: string | null;
}, providerBaseUrls?: Record<string, string>) {
  const overrides = { inputUsdPerMillion: settings?.inputUsdPerMillion ?? null,
    outputUsdPerMillion: settings?.outputUsdPerMillion ?? null };
  if (overrides.inputUsdPerMillion !== null && overrides.outputUsdPerMillion !== null) return overrides;
  const models = [...new Set(roles.flatMap(role => role.executor?.executionMode === 'model' ? [role.executor.model] : []))].sort();
  if (!models.length) return null;
  const modelRates = models.map(model => ({ model, pricing: resolveModelPricing(model, {
    inputUsdPerMillion: overrides.inputUsdPerMillion === null ? null : Number(overrides.inputUsdPerMillion),
    outputUsdPerMillion: overrides.outputUsdPerMillion === null ? null : Number(overrides.outputUsdPerMillion),
  }, providerBaseUrls ? providerBaseUrls[model] ?? '' : undefined) }));
  if (modelRates.some(item => !item.pricing)) return null;
  return { ...overrides, modelRates };
}

export async function readTeamModelPricing(tx: TeamDatabase, owner: string, roles: TeamRole[],
  settings?: { inputUsdPerMillion: string | null; outputUsdPerMillion: string | null }) {
  const executors = roles.flatMap(role => role.executor?.executionMode === 'model' ? [role.executor] : []);
  const ids = executors.map(executor => executor.connectionId);
  const connections = ids.length ? await tx.select().from(modelConnections)
    .where(and(eq(modelConnections.owner, owner), inArray(modelConnections.id, ids))) : [];
  // A model used through multiple endpoints is priced only if all those endpoints are trusted.
  const tariffs = executors.map(executor => ({ executor, url: connections.find(connection => connection.id === executor.connectionId)?.baseUrl ?? '' }));
  for (const { executor, url } of tariffs) {
    if (!resolveModelPricing(executor.model, {
      inputUsdPerMillion: settings?.inputUsdPerMillion == null ? null : Number(settings.inputUsdPerMillion),
      outputUsdPerMillion: settings?.outputUsdPerMillion == null ? null : Number(settings.outputUsdPerMillion),
    }, url)) return null;
  }
  return teamModelPricing(roles, settings, Object.fromEntries(tariffs.map(({ executor, url }) => [executor.model, url])));
}

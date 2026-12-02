import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { lockMemoryOwner } from '../research-memory/research-memory.fence';
import { resolveModelCapabilities } from './model-registry';
import type { ModelPricing } from '../../../shared/model-registry.interface';
import { randomUUID } from 'node:crypto';
import { and, desc, eq, sql } from 'drizzle-orm';
import { DRIZZLE_DATABASE, type PostgresJsDatabase } from '../../common/platform';
import { llmBudgetSettings, llmBudgetUsage } from '../../database/llm-budget.schema';
import type { LlmBudgetSettings, LlmBudgetUsage } from '@shared/council.interface';
import {
  BudgetExceededException, DEFAULT_LLM_BUDGET, estimateInputTokens,
  normalizeBudgetSettings, settleTokenUsage, modelInputBudget, resolveModelPricing, usageCostUsd,
  type BudgetMessage, type BudgetReason, type SettledTokenUsage, type TokenReservation,
} from './llm-budget.rules';

type Transaction = Parameters<Parameters<PostgresJsDatabase['transaction']>[0]>[0];
type SettingsRow = typeof llmBudgetSettings.$inferSelect;
export interface BudgetReservation extends TokenReservation { id: string; taskId: string; omitOutputLimit?: boolean;
  replayed?: boolean;
  /** The user's rate at reservation time, never a provider invoice or a read-time repricing. */
  estimateRates?: ModelPricing }
export interface ReserveBudgetRequest {
  dispatchKey?: string;
  requestHash?: string;
  taskId?: string;
  purpose?: string;
  model: string;
  providerBaseUrl?: string;
  messages: readonly BudgetMessage[];
  maxOutputTokens?: number;
}

@Injectable()
export class LlmBudgetService {
  constructor(@Inject(DRIZZLE_DATABASE) private readonly db: PostgresJsDatabase) {}

  private settingsFromRow(row?: SettingsRow): LlmBudgetSettings {
    if (!row) return { ...DEFAULT_LLM_BUDGET };
    return normalizeBudgetSettings({
      enabled: row.enabled,
      dailyTokenLimit: row.dailyTokenLimit, monthlyTokenLimit: row.monthlyTokenLimit,
      perTaskTokenLimit: row.perTaskTokenLimit, maxInputTokens: row.maxInputTokens,
      maxOutputTokens: row.maxOutputTokens, maxCallsPerTask: row.maxCallsPerTask,
      dailyCallLimit: row.dailyCallLimit,
      inputUsdPerMillion: row.inputUsdPerMillion === null ? null : Number(row.inputUsdPerMillion),
      outputUsdPerMillion: row.outputUsdPerMillion === null ? null : Number(row.outputUsdPerMillion),
    });
  }

  private async ownerLock(tx: Transaction, userId: string): Promise<void> {
    // The transaction-scoped lock serializes reservations across pools/workers.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${'llm-budget:' + userId}, 0))`);
  }

  async getSettings(userId: string): Promise<LlmBudgetSettings> {
    const [row] = await this.db.select().from(llmBudgetSettings).where(eq(llmBudgetSettings.owner, userId));
    return this.settingsFromRow(row);
  }

  async saveSettings(userId: string, input: unknown): Promise<LlmBudgetSettings> {
    const settings = normalizeBudgetSettings(input);
    await this.db.transaction(async (tx) => {
      await this.ownerLock(tx, userId);
      const values = {
        ...settings, owner: userId, updatedAt: new Date(),
        inputUsdPerMillion: settings.inputUsdPerMillion === null ? null : String(settings.inputUsdPerMillion),
        outputUsdPerMillion: settings.outputUsdPerMillion === null ? null : String(settings.outputUsdPerMillion),
      };
      await tx.insert(llmBudgetSettings).values(values)
        .onConflictDoUpdate({ target: llmBudgetSettings.owner, set: values });
    });
    return settings;
  }

  private async totals(tx: Transaction, userId: string, taskId: string) {
    // All periods use UTC, independent of the server/session timezone.
    const day = sql`date_trunc('day', CURRENT_TIMESTAMP AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`;
    const month = sql`date_trunc('month', CURRENT_TIMESTAMP AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`;
    const [row] = await tx.select({
      dayTokens: sql<number>`coalesce(sum(${llmBudgetUsage.chargedTokens}) filter (where ${llmBudgetUsage.createdAt} >= ${day}), 0)`.mapWith(Number),
      monthTokens: sql<number>`coalesce(sum(${llmBudgetUsage.chargedTokens}) filter (where ${llmBudgetUsage.createdAt} >= ${month}), 0)`.mapWith(Number),
      dayCalls: sql<number>`count(*) filter (where ${llmBudgetUsage.createdAt} >= ${day})`.mapWith(Number),


      monthCost: sql<number>`coalesce(sum(${llmBudgetUsage.costUsd}), 0)`.mapWith(Number),
      unknownCost: sql<number>`count(*) filter (where ${llmBudgetUsage.costUsd} is null)`.mapWith(Number),
      monthInput: sql<number>`coalesce(sum(${llmBudgetUsage.inputTokens}) filter (where ${llmBudgetUsage.createdAt} >= ${month}), 0)`.mapWith(Number),
      monthOutput: sql<number>`coalesce(sum(${llmBudgetUsage.outputTokens}) filter (where ${llmBudgetUsage.createdAt} >= ${month}), 0)`.mapWith(Number),
    }).from(llmBudgetUsage).where(and(eq(llmBudgetUsage.owner, userId), sql`${llmBudgetUsage.createdAt} >= ${month}`));
    const [task] = await tx.select({
      taskTokens: sql<number>`coalesce(sum(${llmBudgetUsage.chargedTokens}), 0)`.mapWith(Number),
      taskCalls: sql<number>`count(*)`.mapWith(Number),
    }).from(llmBudgetUsage).where(and(eq(llmBudgetUsage.owner, userId), eq(llmBudgetUsage.taskId, taskId)));
    const [reserved] = await tx.select({ reservedTokens: sql<number>`coalesce(sum(${llmBudgetUsage.chargedTokens}), 0)`.mapWith(Number) })
      .from(llmBudgetUsage).where(and(eq(llmBudgetUsage.owner, userId), eq(llmBudgetUsage.status, 'reserved')));
    return { ...row, ...task, ...reserved };
  }

  async reserve(userId: string, input: ReserveBudgetRequest, beforeDispatch?: () => Promise<void>, transaction?: Transaction): Promise<BudgetReservation> {
    const text = (value: unknown, fallback: string, maximum: number): string => {
      if (value === undefined) return fallback;
      if (typeof value !== 'string' || !value.trim() || value.length > maximum || /[\u0000-\u001f]/u.test(value)) {
        throw new BadRequestException('Invalid LLM request metadata');
      }
      return value.trim();
    };
    const taskId = text(input.taskId, randomUUID(), 160);
    const purpose = text(input.purpose, 'analysis', 160);
    const model = text(input.model, '', 120);
    const inputTokens = estimateInputTokens(input.messages, model);
    if (input.maxOutputTokens !== undefined && (!Number.isSafeInteger(input.maxOutputTokens) || input.maxOutputTokens < 1)) {
      throw new BadRequestException('maxOutputTokens must be a positive integer');
    }
    if (Boolean(input.dispatchKey) !== Boolean(input.requestHash)) throw new BadRequestException('LLM_DISPATCH_IDENTITY_REQUIRED');
    const reserveInTransaction = async (tx: Transaction): Promise<BudgetReservation> => {
      await this.ownerLock(tx, userId);
      if (input.dispatchKey) {
        const [prior] = await tx.select().from(llmBudgetUsage).where(and(eq(llmBudgetUsage.owner, userId), eq(llmBudgetUsage.dispatchKey, input.dispatchKey)));
        if (prior) {
          if (prior.requestHash !== input.requestHash || prior.model !== model || prior.taskId !== taskId) throw new ConflictException('LLM_DISPATCH_CONFLICT');
          return { id: prior.id, taskId, inputTokens: prior.inputTokens, maxOutputTokens: prior.maxOutputTokens,
            reservedTokens: prior.reservedTokens, replayed: true,
            ...(prior.inputRate !== null && prior.cachedInputRate !== null && prior.outputRate !== null
              ? { estimateRates: { inputUsdPerMillion: Number(prior.inputRate), cachedInputUsdPerMillion: Number(prior.cachedInputRate), outputUsdPerMillion: Number(prior.outputRate) } } : {}) };
        }
      }
      const [row] = await tx.select().from(llmBudgetSettings).where(eq(llmBudgetSettings.owner, userId));
      const settings = this.settingsFromRow(row);
      if (inputTokens > modelInputBudget(model, settings, input.maxOutputTokens)) throw new BudgetExceededException('input_tokens', taskId);
      // A durable request hash describes the actual wire cap. A changed budget
      // cannot silently clamp the reservation while leaving a larger SDK cap.
      if (input.dispatchKey && settings.enabled && input.maxOutputTokens !== undefined
        && input.maxOutputTokens > settings.maxOutputTokens) throw new BadRequestException('RUNTIME_OUTPUT_LIMIT_CHANGED');
      // Keep a finite usage estimate for providers that omit accounting. It is not sent as a cap when limits are off.
      const maxOutputTokens = settings.enabled
        ? Math.min(input.maxOutputTokens ?? settings.maxOutputTokens, settings.maxOutputTokens)
        : input.maxOutputTokens ?? 4096;
      if (maxOutputTokens > resolveModelCapabilities(model).maxOutputTokens) throw new BadRequestException('MODEL_OUTPUT_LIMIT');
      const reservedTokens = inputTokens + maxOutputTokens;
      const rates = resolveModelPricing(model, settings, input.providerBaseUrl ?? '');
      const used = await this.totals(tx, userId, taskId);
      const checks: Array<[BudgetReason, boolean]> = [
        ['daily_calls', used.dayCalls + 1 > settings.dailyCallLimit],
        ['task_calls', used.taskCalls + 1 > settings.maxCallsPerTask],
        ['daily_tokens', used.dayTokens + reservedTokens > settings.dailyTokenLimit],
        ['monthly_tokens', used.monthTokens + reservedTokens > settings.monthlyTokenLimit],
        ['task_tokens', used.taskTokens + reservedTokens > settings.perTaskTokenLimit],
      ];
      const blocked = checks.find(([, exceeded]) => exceeded);
      if (settings.enabled && blocked) throw new BudgetExceededException(blocked[0], taskId);
      const id = randomUUID();
      await tx.insert(llmBudgetUsage).values({
        dispatchKey: input.dispatchKey ?? null, requestHash: input.requestHash ?? null,
        id, owner: userId, taskId, purpose, model, inputTokens, outputTokens: maxOutputTokens,
        maxOutputTokens, reservedTokens, chargedTokens: reservedTokens, status: 'reserved',
        inputRate: rates ? String(rates.inputUsdPerMillion) : null,
        cachedInputRate: rates ? String(rates.cachedInputUsdPerMillion) : null,
        outputRate: rates ? String(rates.outputUsdPerMillion) : null,
        costUsd: usageCostUsd({ inputTokens, outputTokens: maxOutputTokens, chargedTokens: reservedTokens, known: false }, rates),
      });
      return { id, taskId, inputTokens, maxOutputTokens, reservedTokens,
        omitOutputLimit: !settings.enabled && input.maxOutputTokens === undefined,
        ...(rates ? { estimateRates: rates } : {}) };
    };
    const reservation = transaction ? await reserveInTransaction(transaction) : await this.db.transaction(reserveInTransaction);
    if (reservation.replayed) return reservation;
    if (transaction) { await beforeDispatch?.(); return reservation; }
    // This callback has no transport capability. Rollback is confined to its failure,
    // before the reservation is returned to the caller that can start a network call.
    try { await beforeDispatch?.(); }
    catch (error) {
      await this.db.transaction(async tx => {
        await this.ownerLock(tx, userId);
        await tx.delete(llmBudgetUsage).where(and(eq(llmBudgetUsage.owner, userId),
          eq(llmBudgetUsage.id, reservation.id), eq(llmBudgetUsage.status, 'reserved')));
      });
      throw error;
    }
    return reservation;
  }

  /** Provider facts correct an unknown charge without erasing its prior accounting history. */
  async reconcileDispatchUsage(userId: string, id: string, eventId: string, usage: unknown): Promise<void> {
    if (!eventId || eventId.length > 200) throw new BadRequestException('LLM_USAGE_EVENT_REQUIRED');
    await this.db.transaction(async tx => {
      await this.ownerLock(tx, userId);
      const [row] = await tx.select().from(llmBudgetUsage).where(and(eq(llmBudgetUsage.owner, userId), eq(llmBudgetUsage.id, id)));
      if (!row?.dispatchKey) throw new NotFoundException('LLM_DISPATCH_NOT_FOUND');
      const prior = await tx.execute(sql`select event_id from agent_model_usage_corrections where owner=${userId} and budget_id=${id} and event_id=${eventId}`);
      if (prior.length) return;
      const result = settleTokenUsage(row, usage);
      if (!result.known) throw new BadRequestException('LLM_PROVIDER_USAGE_FACT_REQUIRED');
      await tx.execute(sql`insert into agent_model_usage_corrections(owner,budget_id,event_id,prior_status,prior_tokens,corrected_tokens,facts)
        values(${userId},${id},${eventId},${row.status},${row.chargedTokens},${result.chargedTokens},${JSON.stringify(usage)}::jsonb)`);
      await tx.update(llmBudgetUsage).set({ inputTokens: result.inputTokens, outputTokens: result.outputTokens,
        chargedTokens: result.chargedTokens, ...this.costFields(row, result), status: 'completed', settledAt: new Date() })
        .where(and(eq(llmBudgetUsage.owner, userId), eq(llmBudgetUsage.id, id)));
    });
  }

  async settle(userId: string, id: string, usage?: unknown, failed = false): Promise<SettledTokenUsage> {
    return this.db.transaction(async (tx) => {
      await this.ownerLock(tx, userId);
      const [row] = await tx.select().from(llmBudgetUsage)
        .where(and(eq(llmBudgetUsage.owner, userId), eq(llmBudgetUsage.id, id)));
      if (!row) throw new NotFoundException('LLM reservation not found');
      if (row.status !== 'reserved') return {
        inputTokens: row.inputTokens, outputTokens: row.outputTokens, chargedTokens: row.chargedTokens,
        known: row.status === 'completed', cachedInputTokens: row.cachedInputTokens, reasoningTokens: row.reasoningTokens,
      };
      const usageRecord = usage && typeof usage === 'object' ? usage as Record<string, unknown> : null;
      const confirmedPreExecutionZero = failed && Boolean(usageRecord
        && usageRecord.prompt_tokens === 0 && usageRecord.completion_tokens === 0
        && (usageRecord.total_tokens === undefined || usageRecord.total_tokens === 0));
      if (confirmedPreExecutionZero) {
        const released: SettledTokenUsage = { inputTokens: 0, outputTokens: 0, chargedTokens: 0, known: true };
        await tx.update(llmBudgetUsage).set({
          inputTokens: 0, outputTokens: 0, chargedTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, costUsd: '0.00000000', status: 'completed', settledAt: new Date(),
        }).where(and(eq(llmBudgetUsage.owner, userId), eq(llmBudgetUsage.id, id)));
        return released;
      }
      const result = settleTokenUsage(row, failed ? undefined : usage);
      await tx.update(llmBudgetUsage).set({
        inputTokens: result.inputTokens, outputTokens: result.outputTokens, chargedTokens: result.chargedTokens,
        ...this.costFields(row, result), status: failed ? 'failed_unknown' : result.known ? 'completed' : 'estimated', settledAt: new Date(),
      }).where(and(eq(llmBudgetUsage.owner, userId), eq(llmBudgetUsage.id, id)));
      return result;
    });
  }

  private costFields(row: typeof llmBudgetUsage.$inferSelect, usage: SettledTokenUsage) {
    const rates = row.inputRate !== null && row.cachedInputRate !== null && row.outputRate !== null ? {
      inputUsdPerMillion: Number(row.inputRate), cachedInputUsdPerMillion: Number(row.cachedInputRate),
      outputUsdPerMillion: Number(row.outputRate),
    } : null;
    return { cachedInputTokens: usage.cachedInputTokens ?? 0, reasoningTokens: usage.reasoningTokens ?? 0,
      costUsd: usageCostUsd(usage, rates) };
  }

  /** Never release an unlinked call or an expired but unresolved outbound dispatch. */
  async reconcileOrphanReservations(userId: string): Promise<number> {
    return this.db.transaction(async tx => {
      // Match runtime lock order, fencing late receipts and new dispatches throughout reconciliation.
      await lockMemoryOwner(tx, userId);
      await this.ownerLock(tx, userId);
      const changed = await tx.execute(sql`
        update llm_budget_usage b set status='failed_unknown', settled_at=now()
        where b.owner=${userId} and b.status='reserved'
          and exists (select 1 from agent_runtime_steps s join agent_runtime_runs r on r.id=s.run_id and r.owner=s.owner
            where s.budget_id=b.id and s.owner=b.owner::text and (r.lease_until is null or r.lease_until < now())
              and r.state in ('settled_unknown','failed','cancelled','rejected','accepted')
              and (s.state <> 'dispatched' or r.state='settled_unknown') and s.response_enc is null
              and not exists (select 1 from agent_runtime_steps active
                where active.run_id=r.id and active.owner=r.owner and active.state='dispatched' and active.id<>s.id)
              and not exists (select 1 from agent_tool_invocations i
                where i.run_id=r.id and i.owner=r.owner and i.state in ('dispatched','provider_unknown') and i.result_enc is null))
        returning b.id`);
      return changed.length;
    });
  }

  async getUsage(userId: string): Promise<LlmBudgetUsage> {
    return this.db.transaction(async (tx) => {
      await this.ownerLock(tx, userId);
      const [row] = await tx.select().from(llmBudgetSettings).where(eq(llmBudgetSettings.owner, userId));
      const settings = this.settingsFromRow(row);
      const used = await this.totals(tx, userId, '');
      const recent = await tx.select().from(llmBudgetUsage).where(eq(llmBudgetUsage.owner, userId))
        .orderBy(desc(llmBudgetUsage.createdAt)).limit(30);
      return {
        settings, dayTokens: used.dayTokens, monthTokens: used.monthTokens, dayCalls: used.dayCalls,
        reservedTokens: used.reservedTokens,
        estimatedCostUsd: used.unknownCost ? null : used.monthCost,
        recent: recent.map((item) => ({
          id: item.id, taskId: item.taskId, purpose: item.purpose, model: item.model,
          inputTokens: item.inputTokens, outputTokens: item.outputTokens, chargedTokens: item.chargedTokens,
          cachedInputTokens: item.cachedInputTokens, reasoningTokens: item.reasoningTokens, costUsd: item.costUsd,
          status: item.status, createdAt: item.createdAt.toISOString(),
        })),
      };
    });
  }
}

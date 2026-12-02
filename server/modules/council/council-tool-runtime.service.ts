import { z } from 'zod';
import { registeredPrompt, registeredWorkflowPrompt } from '../research-core/prompt-registry';
import { CouncilRuntimeGuard, readCouncilGuardSnapshot, selectCouncilGuardDependencies, councilGuardIds, storedGuardSelection, storedGuardSnapshot } from './council-runtime-guard';
import { CouncilStreamService } from './council-stream.service';
import { stablePromptInput } from '../llm-budget/prompt-prefix';
import { ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, eq, isNull, sql } from 'drizzle-orm';
import type { ModelMessage } from 'ai';
import { DRIZZLE_DATABASE, type PostgresJsDatabase } from '../../common/platform';
import { assertFrozenInputSnapshot, canonicalHash } from '../../common/agent-contract';
import { councilSessions } from '../../database/council.schema';
import { libraryEvidenceAvailable, libraryEvidenceReferences } from '../../database/data-library-visibility';
import { dataLibraryVersions } from '../../database/data-library.schema';
import { researchDatasetVersions } from '../../database/research-artifacts.schema';
import { datasetContentHash } from '../data-library/data-dataset.rules';
import { readDataset } from '../data-library/data-dataset.service';
import { assertSourceVersions } from '../research-artifacts/research-artifacts.rules';
import { toolConnections } from '../../database/tool-connections.schema';
import { ToolActionsService } from '../tool-actions/tool-actions.service';
import type { ToolActionPreview } from '../tool-actions/tool-actions.rules';
import type { CouncilMember } from '../../../shared/council.interface';
import type { AgentDataClass, AgentToolDescriptor, AgentToolScope } from '../../../shared/agent-tooling.interface';
import type { CouncilRuntimePending, CouncilRuntimeRecoveryInput, RuntimeFrozenInputSnapshot, RuntimeIdentity } from '../../../shared/research-runtime.interface';
import type { ResearchToolScope } from '../../../shared/research-tools.interface';
import type { ModelStepRequest } from '../research-core/model-step.interface';
import { ModelStepService } from '../research-core/model-step.service';
import { LlmBudgetService } from '../llm-budget/llm-budget.service';
import { ResearchToolsService } from '../research-tools/research-tools.service';
import { ResearchRuntimeService, type RuntimeLoopPorts } from '../research-runtime/research-runtime.service';
import { RuntimeJournalService } from '../research-runtime/runtime-journal.service';
import { RuntimeDispatchService } from '../research-runtime/runtime-dispatch.service';
import { RuntimeInvocationsService } from '../research-runtime/runtime-invocations.service';
import { ModelCapabilityService } from '../research-runtime/model-capability.service';
import { ToolConnectionsService } from '../tool-connections/tool-connections.service';
import { ToolBudgetService } from '../tool-connections/tool-budget.service';
import { catalogSnapshot } from '../tool-connections/tool-catalog.service';
import type { CouncilEvidence } from './council.rules';
import type { MemberAttempt } from './council-member-attempts.service';
import { CouncilMemberAttemptsService } from './council-member-attempts.service';
import { councilMemberAttempts, councilRecoveryRequests } from '../../database/simple-council.schema';
import { frozenPublicBrowserStartUrls } from './council-browser-scope';
import { assertCouncilRosterMember, councilRosterToolIds } from './council.roster';
import { assertTeamExecutionFence, assertTeamExecutionInTransaction, lockTeamOwner } from '../../database/team-context';
import { teamVisibleEvidence } from '../../database/team-member-sources';
import { teamCommissions } from '../../database/teams.schema';
import type { ResearchTask, ResearchTaskAttempt } from '../../../shared/research-workflow.interface';


/** Shared full-depth guard used at freeze/acceptance and by the offline PG benchmark. */
export async function verifyFrozenCouncilDatasets(db: PostgresJsDatabase, owner: string, frozen: RuntimeFrozenInputSnapshot): Promise<void> {
  for (const ref of frozen.datasets) {
    const saved = await db.transaction(tx => readDataset(tx, owner, ref.datasetVersionId));
    if (saved.metadata.contentHash !== ref.contentHash || datasetContentHash(saved.metadata, saved.rows) !== ref.contentHash) {
      throw new Error('RUNTIME_DATASET_CHANGED');
    }
  }
}

const legacyReceiptUsage = z.object({ inputTokens: z.number().int().nonnegative().nullable(),
  outputTokens: z.number().int().nonnegative().nullable(), totalTokens: z.number().int().nonnegative().nullable(),
  cachedInputTokens: z.number().int().nonnegative().nullable().optional(),
  reasoningTokens: z.number().int().nonnegative().nullable().optional(),
  cacheCreationInputTokens: z.number().int().nonnegative().nullable().optional() });
type Session = typeof councilSessions.$inferSelect & { memberAttempt?: MemberAttempt };
export class ResearchRuntimeSuspended extends Error {
  constructor(
    readonly runId: string,
    readonly state: string,
    readonly code?: string,
    readonly tokens?: number,
    readonly usageUnknown?: boolean,
  ) {
    super(`RESEARCH_RUNTIME_${state.toUpperCase()}`);
  }
}
const json = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** Freeze complete facts once; subsequent runs must not refill old inputs with today's values. */
export function freezeCouncilInput(evidence: CouncilEvidence[], context: Record<string, unknown>): RuntimeFrozenInputSnapshot {
  const originals = evidence.filter(item => item.sourceName === 'Frozen owner context').map(item => JSON.parse(item.content) as Record<string, unknown>);
  const holdings: RuntimeFrozenInputSnapshot['payload']['holdings'] = [], cash: RuntimeFrozenInputSnapshot['payload']['cash'] = [];
  for (const source of originals) {
    if (Array.isArray(source.holdings)) for (const raw of source.holdings) {
      if (!raw || typeof raw !== 'object' || typeof raw.ticker !== 'string') throw new Error('FROZEN_HOLDING_INVALID');
      holdings.push({ ...json(raw), accountId: String(raw.accountId ?? 'owner-portfolio'),
        instrumentId: `${String(raw.market ?? 'UNKNOWN')}:${raw.ticker}`,
        quantity: raw.shares === null || raw.quantity === null || raw.shares === undefined && raw.quantity === undefined
          ? null : String(raw.shares ?? raw.quantity) });
    }
    if (Array.isArray(source.cash)) for (const raw of source.cash) {
      if (!raw || typeof raw !== 'object' || typeof raw.currency !== 'string') throw new Error('FROZEN_CASH_INVALID');
      cash.push({ ...json(raw), accountId: String(raw.accountId ?? 'owner-portfolio'),
        amount: raw.amount === null || raw.amount === undefined ? null : String(raw.amount), currency: raw.currency });
    }
  }
  const frozenContext = stablePromptInput(json(context));
  // The complete owner rows appear once in the protected payload, rather than twice in the prompt budget.
  if (Array.isArray(frozenContext.evidence)) frozenContext.evidence = frozenContext.evidence.map(item =>
    item?.sourceName === 'Frozen owner context' || item?.source === 'Frozen owner context'
      ? { ...item, content: 'Complete owner facts are in the frozen holdings/cash and ownerContext fields.' } : item);
  const payload = json({ holdings, cash, sourcePayloads: [], context: { ...frozenContext,
    ownerContext: originals.map(({ holdings: _holdings, cash: _cash, ...rest }) => rest) } });
  const snapshot = { version: 1, datasetVersionIds: [], datasets: [], payload, payloadHash: canonicalHash(payload) };
  assertFrozenInputSnapshot(snapshot);
  return snapshot;
}

@Injectable()
export class CouncilToolRuntimeService {
  constructor(@Inject(DRIZZLE_DATABASE) private readonly db: PostgresJsDatabase,
    private readonly model: ModelStepService, private readonly capabilities: ModelCapabilityService,
    private readonly journal: RuntimeJournalService, private readonly dispatch: RuntimeDispatchService,
    private readonly invocations: RuntimeInvocationsService, private readonly tools: ResearchToolsService,
    private readonly connections: ToolConnectionsService, private readonly toolBudgets: ToolBudgetService,
    private readonly budgets: LlmBudgetService, private readonly actions: ToolActionsService) {}

  private async requireStampedAuthority(owner: string, run: Awaited<ReturnType<RuntimeJournalService['read']>>): Promise<void> {
    if (run.policy.authoritySelection !== undefined && run.policy.authoritySnapshot !== undefined) return;
    if (run.initialRequest && canonicalHash(run.initialRequest) !== run.initialRequestHash) throw new Error('RUNTIME_REQUEST_CONFLICT');
    if (canonicalHash(run.frozenInput) !== run.frozenInputHash) throw new Error('RUNTIME_FROZEN_INPUT_CHANGED');
    let settledReceipts = 0;
    for (const step of run.steps) {
      if (!step.responseEnc) continue;
      await this.journal.request(owner, run.id, step.id);
      const response: unknown = await this.journal.response(owner, run.id, step.id);
      if (canonicalHash(response) !== step.responseHash) throw new Error('RUNTIME_RESPONSE_CONFLICT');
      if (!step.budgetId) continue;
      const usage = response && typeof response === 'object' && 'usage' in response ? response.usage : null;
      const parsed = legacyReceiptUsage.safeParse(usage);
      await this.dispatch.settle(owner, step.budgetId, parsed.success ? { ...parsed.data, inputTokens: parsed.data.inputTokens, outputTokens: parsed.data.outputTokens, totalTokens: parsed.data.totalTokens } : null);
      settledReceipts++;
    }
    throw new ConflictException({ code: 'RUNTIME_LEGACY_AUTHORITY_REAUTH_REQUIRED', runId: run.id, settledReceipts,
      message: 'Saved receipts were reconciled offline. This old run cannot prove continuous authority; start a newly authorized run before dispatch or publication.' });
  }

  async eligible(owner: string, row: Session, member: CouncilMember): Promise<boolean> {
    if (member.executionMode === 'local' || member.executionMode === 'a2a' || row.checkpoint?.toolRuntimeVersion !== 1 || row.checkpoint.workflow) return false;
    const identity = this.identity(owner, row, member);
    return this.resolveExecutionRoute(owner, identity, member, false);
  }

  async eligibleWorkflowTask(owner: string, row: Session, member: CouncilMember,
    task: ResearchTask, attempt: ResearchTaskAttempt): Promise<boolean> {
    if (member.executionMode === 'local' || member.executionMode === 'a2a'
      || !row.checkpoint?.workflow || row.checkpoint.workflow.toolMode === 'prefetch' || attempt.kind !== 'work') {
      return false;
    }
    const identity = this.workflowIdentity(owner, row, member, task, attempt);
    return this.resolveExecutionRoute(owner, identity, member, true);
  }

  private async resolveExecutionRoute(owner: string, identity: RuntimeIdentity, member: CouncilMember, allowMissingConnection: boolean): Promise<boolean> {
    const hash = canonicalHash(identity);
    const retained = await this.db.execute(sql`select route from agent_runtime_execution_routes where owner=${owner} and identity_hash=${hash}`);
    if (retained.length) return retained[0].route !== 'legacy';
    let enabled = false;
    try {
      enabled = await this.capabilities.enabled(owner, member.connectionId, member.model);
    } catch (error) {
      if (!allowMissingConnection || !(error instanceof Error) || error.message !== 'MODEL_CONNECTION_UNAVAILABLE') throw error;
    }
    const config = enabled ? await this.model.resolve(owner, member.connectionId, member.model) : null;
    const route = enabled ? 'controlled' : 'legacy';
    await this.db.execute(sql`insert into agent_runtime_execution_routes(owner,identity_hash,identity,route,model_config)
      values(${owner},${hash},${JSON.stringify(identity)}::jsonb,${route},${JSON.stringify(config)}::jsonb)
      on conflict(owner,identity_hash) do nothing`);
    const saved = await this.db.execute(sql`select route from agent_runtime_execution_routes where owner=${owner} and identity_hash=${hash}`);
    return saved[0].route !== 'legacy';
  }

  private identity(owner: string, row: Session, member: CouncilMember): RuntimeIdentity {
    if (!row.checkpoint) throw new Error('RUNTIME_CHECKPOINT_REQUIRED');
    return { owner, sessionId: row.id, cycleId: row.checkpoint.cycleId, revision: row.revision,
      memberId: member.id, turn: row.checkpoint.nextTurn, executionAttempt: row.memberAttempt?.attempt ?? 1 };
  }

  private workflowIdentity(owner: string, row: Session, member: CouncilMember,
    task: ResearchTask, attempt: ResearchTaskAttempt): RuntimeIdentity {
    if (!row.checkpoint) throw new Error('RUNTIME_CHECKPOINT_REQUIRED');
    const savedIndex = task.attempts.findIndex(item => item.id === attempt.id);
    const executionAttempt = savedIndex >= 0 ? savedIndex + 1 : task.attempts.length + 1;
    return {
      owner,
      sessionId: row.id,
      cycleId: task.cycleId,
      revision: row.revision,
      memberId: member.id,
      turn: task.position,
      executionAttempt,
      taskId: task.id,
      attemptId: attempt.id,
      workKey: task.workKey ?? task.key,
    };
  }

  async pending(owner: string, runId: string): Promise<CouncilRuntimePending> {
    await this.journal.recover(owner, runId);
    const run = await this.journal.read(owner, runId), last = run.steps.at(-1);
    return { runId, memberId: String(run.identity.memberId), turn: Number(run.identity.turn),
      ...(typeof run.identity.taskId === 'string' ? { taskId: run.identity.taskId } : {}),
      ...(typeof run.identity.workKey === 'string' ? { workKey: run.identity.workKey } : {}),
      ...(typeof run.policy.memberAttemptId === 'string' ? { attemptId: run.policy.memberAttemptId }
        : typeof run.identity.attemptId === 'string' ? { attemptId: run.identity.attemptId } : {}),
      state: run.state, expectedCursor: run.cursor, ...(last ? { stepId: last.id } : {}) };
  }

  async interrupted(owner: string, row: Session): Promise<CouncilRuntimePending[]> {
    const rows = await this.db.execute(sql`select id from agent_runtime_runs where owner=${owner}
      and identity->>'sessionId'=${row.id} and identity->>'cycleId'=${row.checkpoint?.cycleId ?? ''}
      and state not in ('accepted','cancelled','settled_unknown')`);
    return Promise.all(rows.map(item => this.pending(owner, String(item.id))));
  }

  async cancelSession(owner: string, sessionId: string): Promise<void> {
    const rows = await this.db.execute(sql`select id from agent_runtime_runs where owner=${owner}
      and identity->>'sessionId'=${sessionId} and state not in ('accepted','cancelled','settled_unknown')`);
    for (const row of rows) {
      await this.journal.cancel(owner, String(row.id));
      await this.actions.cancelRun(owner, String(row.id));
    }
  }

  async settled(owner: string, runId: string): Promise<boolean> {
    const run = await this.journal.read(owner, runId).catch(() => null);
    return Boolean(run && ['cancelled', 'accepted', 'settled_unknown'].includes(run.state));
  }

  async recover(owner: string, sessionId: string, input: CouncilRuntimeRecoveryInput): Promise<boolean> {
    const hash = canonicalHash({ sessionId, ...input });
    return this.db.transaction(async tx => {
      const [session] = await tx.select().from(councilSessions).where(and(eq(councilSessions.owner, owner),
        eq(councilSessions.id, sessionId), isNull(councilSessions.deletedAt))).for('update');
      if (!session) throw new NotFoundException('RESEARCH_CONVERSATION_NOT_FOUND');
      const [prior] = await tx.select().from(councilRecoveryRequests).where(and(eq(councilRecoveryRequests.owner, owner),
        eq(councilRecoveryRequests.requestKey, input.requestKey)));
      if (prior) { if (prior.inputHash !== hash) throw new ConflictException('REQUEST_KEY_CONFLICT'); return false; }
      if (session.revision !== input.expectedRevision) throw new ConflictException('RESEARCH_REVISION_CHANGED');
      const pending = session.checkpoint?.runtimePending?.find(item => item.runId === input.runtimeTarget.runId);
      if (!pending || pending.expectedCursor !== input.runtimeTarget.expectedCursor
        || input.runtimeTarget.stepId && pending.stepId !== input.runtimeTarget.stepId) throw new ConflictException('RUNTIME_TARGET_CHANGED');
      const run = await tx.execute(sql`select identity,policy,state,cursor from agent_runtime_runs
        where owner=${owner} and id=${pending.runId} for update`);
      const identity = run[0]?.identity as Record<string, unknown> | undefined;
      if (!identity || identity.sessionId !== sessionId || identity.cycleId !== session.checkpoint?.cycleId
        || identity.revision !== session.revision || input.action !== 'check_existing' && run[0].cursor !== pending.expectedCursor) throw new ConflictException('RUNTIME_TARGET_CHANGED');
      if (input.action === 'check_existing') {
        // Only reconcile local receipts/expired leases; this API never queries or resends synchronous model requests.
        const saved = await this.journal.recoverInTransaction(tx, owner, pending.runId);
        await tx.update(councilSessions).set({ checkpoint: { ...session.checkpoint!, runtimePending:
          session.checkpoint!.runtimePending!.map(item => item.runId === pending.runId
            ? { ...item, state: saved.state, expectedCursor: saved.cursor } : item) } }).where(eq(councilSessions.id, sessionId));
        await tx.insert(councilRecoveryRequests).values({ owner, sessionId, memberId: pending.memberId,
          requestKey: input.requestKey, inputHash: hash, action: 'runtime:check_existing', attemptId: pending.attemptId ?? null });
        return false;
      }
      if (session.status === 'running' || session.checkpoint?.simple?.stopped && input.action !== 'close_unknown') throw new ConflictException('RUNTIME_SESSION_NOT_RESUMABLE');
      await this.journal.authorizeResume(tx, owner, pending.runId, { action: input.action,
        expectedCursor: pending.expectedCursor, stepId: pending.stepId }, inner => this.actions.authorizeResume(inner, owner, pending.runId));
      const resumed = input.action !== 'close_unknown';
      const runtimePending = session.checkpoint!.runtimePending!.map(item => item.runId === pending.runId
        ? { ...item, state: resumed ? input.action === 'resume_approval' ? 'running' : 'failed' : 'settled_unknown', resumeRequested: resumed,
          expectedCursor: item.expectedCursor + 1 } : item).filter(item => item.state !== 'settled_unknown');
      await tx.update(councilSessions).set({ status: resumed ? 'running' : 'paused', error: null,
        checkpoint: { ...session.checkpoint!, runtimePending,
          ...(!resumed && session.checkpoint?.simple ? { simple: { ...session.checkpoint.simple, stopped: true } } : {}) },
        updatedAt: new Date() }).where(eq(councilSessions.id, sessionId));
      if (pending.attemptId) await tx.update(councilMemberAttempts).set({ status: resumed ? 'running' : 'cancelled',
        failure: resumed ? null : { code: 'RUNTIME_CLOSED_UNKNOWN_COST_RETAINED', stage: 'runtime', recoveries: [] },
        updatedAt: new Date() }).where(and(eq(councilMemberAttempts.owner, owner), eq(councilMemberAttempts.id, pending.attemptId)));
      await tx.insert(councilRecoveryRequests).values({ owner, sessionId, memberId: pending.memberId,
        requestKey: input.requestKey, inputHash: hash, action: `runtime:${input.action}`, attemptId: pending.attemptId ?? null });
      return resumed;
    });
  }

  async execute(input: { owner: string; row: Session; member: CouncilMember; prompt: ModelMessage[];
    context: Record<string, unknown>; evidence: CouncilEvidence[];
    shouldContinue(): Promise<boolean>; validate(text: string, evidence: CouncilEvidence[]): Promise<void>;
    activity(name: string, state: 'running' | 'succeeded' | 'failed'): Promise<void>;
  }): Promise<{ text: string; sources: CouncilEvidence[]; runId: string; tokens: number; usageUnknown: boolean }> {
    const { owner, row, member } = input;
    if (!row.checkpoint) throw new Error('RUNTIME_CHECKPOINT_REQUIRED');
    const identity = this.identity(owner, row, member);
    const toolScope: ResearchToolScope = { sessionId: row.id, revision: row.revision, memberId: member.id, memberName: member.name,
      managedRuntime: true,
      turn: row.checkpoint.nextTurn, ticker: row.ticker, language: row.language, webResearch: Boolean(row.profileSnapshot.council?.webResearch),
      expiresAt: Date.now() + 30 * 60_000, ...(row.memberAttempt ? { attemptId: row.memberAttempt.id } : {}) };
    let retained = await this.journal.find(identity);
    if (retained) await this.requireStampedAuthority(owner, retained);
    if (row.memberAttempt && !await new CouncilMemberAttemptsService(this.db).update(owner, row.memberAttempt.id,
      { status: 'running', startedAt: new Date() })) throw new Error('RUNTIME_SOURCE_OR_SCOPE_CHANGED');
    let request: ModelStepRequest;
    let dataClasses: AgentDataClass[] = ['public', ...(input.evidence.some(item => item.sourceName === 'Frozen owner context') ? ['portfolio' as const] : []),
      ...(input.evidence.some(item => item.libraryReferences?.length || item.agentMemory || item.sourceReferences?.length) ? ['private_material' as const] : [])];
    let sourceVersions: AgentToolScope['sourceVersions'] = [];
    for (const ref of libraryEvidenceReferences(input.evidence)) {
      const [version] = await this.db.select().from(dataLibraryVersions).where(and(eq(dataLibraryVersions.owner, owner), eq(dataLibraryVersions.id, ref.versionId), eq(dataLibraryVersions.sourceId, ref.sourceId)));
      if (!version) throw new Error('RUNTIME_SOURCE_OR_SCOPE_CHANGED');
      sourceVersions.push({ sourceId: ref.sourceId, sourceVersionId: ref.versionId, contentHash: version.contentHash });
    }
    if (retained) {
      if (!retained.initialRequest) throw new Error('RUNTIME_INITIAL_REQUEST_UNAVAILABLE');
      request = retained.initialRequest as ModelStepRequest;
      sourceVersions = retained.policy.sourceVersions as AgentToolScope['sourceVersions'];
      dataClasses = retained.policy.dataClasses as AgentDataClass[];
    } else {
      const choices = await this.db.execute(sql`select model_config from agent_runtime_execution_routes
        where owner=${owner} and identity_hash=${canonicalHash(identity)} and route <> 'legacy'`);
      const config = choices[0]?.model_config as Awaited<ReturnType<ModelStepService['resolve']>> | undefined;
      if (!config) throw new Error('RUNTIME_EXECUTION_ROUTE_REQUIRED');
      const budget = await this.budgets.getSettings(owner);
      const bundle = await this.tools.bundle(owner, toolScope), external = await this.connections.freezeCatalog(owner);
      const builtin: AgentToolDescriptor[] = bundle.descriptors.map(tool => ({ id: `builtin:${tool.name}`, connectionId: null,
        catalogVersionId: 'builtin-research-v1', schemaHash: canonicalHash(tool.inputSchema), name: tool.name, description: tool.description,
        inputSchema: tool.inputSchema, effect: tool.effect ?? 'read', dataClasses: tool.name.includes('library') || tool.name.includes('browser') ? ['private_material'] : ['public'],
        timeoutMs: tool.timeoutMs ?? 60_000, maxOutputBytes: tool.maxOutputBytes ?? 24_000,
        supportsCancellation: ['browser_research', 'read_browser_source', 'run_statistics', 'run_backtest'].includes(tool.name),
        supportsStatusLookup: false, remoteIdempotency: 'unsupported' }));
      const granted = external.descriptors.filter(tool => dataClasses.every(kind => tool.dataClasses.includes(kind)));
      const permitted = new Set(await this.db.transaction(tx => councilRosterToolIds(tx, row, member, [...builtin, ...granted].map(tool => tool.connectionId === null ? tool.name : tool.id))));
      const catalog = catalogSnapshot([...builtin, ...granted].filter(tool => permitted.has(tool.connectionId === null ? tool.name : tool.id)), external.connectionRevisions);
      request = { ...config, owner, connectionRevision: 1, maxOutputTokens: budget.enabled ? Math.min(1800, budget.maxOutputTokens) : 1800,
        timeoutMs: 120_000, catalog,
        messages: [...input.prompt.filter(message => message.role === 'system'), { role: 'user',
          content: 'Use the complete immutable research context in the protected frozen-input message. Return only the requested final contribution JSON after any required tool calls.' }] };
      request.promptVersion = registeredPrompt('council.discussion').promptVersion;
      request.promptPrefixVersion = 1;
      const sourceVersionKeys = `{${sourceVersions.map(item => item.sourceVersionId).join(',')}}`;
      const datasetIds = sourceVersions.length ? await this.db.execute(sql`SELECT id FROM research_dataset_versions
        WHERE owner=${owner} AND source_version_id=ANY(${sourceVersionKeys}::uuid[])`) : [];
      const authoritySelection = await selectCouncilGuardDependencies(this.db, owner, {
        sessionId: row.id, scopeKind: row.memberAttempt ? 'member-attempt' : 'turn', defaultModelSettings: !request.connectionId, model: request.model, configHash: request.connectionConfigHash ?? '',
        ids: councilGuardIds({
          sessionId: row.id, connectionId: request.connectionId,
          member: { agentId: member.rosterAgentId, versionId: member.rosterAgentVersionId },
          attemptId: toolScope.attemptId, sourceVersions, datasets: datasetIds,
          references: row.resolvedReferences,
          evidence: input.evidence.map(item => ({ libraryReferences: item.libraryReferences,
            sourceReferences: item.sourceReferences, memorySources: item.agentMemory?.sourceRefs })),
          catalog: request.catalog.descriptors.map(item => ({ connectionId: item.connectionId, versionId: item.catalogVersionId })),
          team: row.checkpoint?.teamContext ? {
            teamId: row.checkpoint.teamContext.teamId, commissionId: row.checkpoint.teamContext.commissionId,
            bindingId: row.checkpoint.teamContext.bindingId,
            members: row.checkpoint.teamContext.members.map(item => ({
              agentId: item.rosterAgentId, versionId: item.rosterAgentVersionId,
              connectionId: item.executor.executionMode === 'local' ? undefined : item.executor.connectionId, grantIds: item.sourceGrantIds,
            })),
            inputRefs: row.checkpoint.teamContext.inputSnapshot.inputRefs,
            workInputs: row.checkpoint.teamContext.plan.work.flatMap(item => item.inputRefs),
          } : undefined,
        }),
      });
      const authoritySnapshot = await readCouncilGuardSnapshot(this.db, owner, authoritySelection);
      const frozenInput = freezeCouncilInput(input.evidence, input.context);
      for (const ref of sourceVersions) {
        const datasets = await this.db.select().from(researchDatasetVersions).where(and(
          eq(researchDatasetVersions.owner, owner), eq(researchDatasetVersions.sourceVersionId, ref.sourceVersionId)));
        for (const dataset of datasets) {
          const saved = await this.db.transaction(tx => readDataset(tx, owner, dataset.id));
          if (dataset.contentHash !== datasetContentHash(saved.metadata, saved.rows)) throw new Error('RUNTIME_DATASET_CHANGED');
          frozenInput.datasets.push({ datasetVersionId: dataset.id, contentHash: dataset.contentHash });
          frozenInput.datasetVersionIds.push(dataset.id);
          frozenInput.payload.sourcePayloads.push({ datasetVersionId: dataset.id, contentHash: dataset.contentHash,
            storageRef: dataset.metadata.storageRef, sourceVersionId: ref.sourceVersionId });
        }
      }
      frozenInput.payloadHash = canonicalHash(frozenInput.payload);
      if (frozenInput.datasetVersionIds.some(id => !authoritySelection.ids.includes(id))) throw new Error('RUNTIME_SOURCE_OR_SCOPE_CHANGED');
      if (canonicalHash(authoritySnapshot) !== canonicalHash(await readCouncilGuardSnapshot(this.db, owner, authoritySelection))) {
        throw new Error('RUNTIME_SOURCE_OR_SCOPE_CHANGED');
      }
      const run = await this.journal.create({ identity, driver: 'controlled', frozenInput, initialRequest: request,
        policy: { loopOwner: 'runtime', maxModelRequestsPerStep: 1, sdkRetries: 0, sdkToolExecution: false, sdkToolApproval: false,
          providerExecutedWrites: false, fallback: null, maxSteps: 6, maxTools: 24, memberAttemptId: row.memberAttempt?.id ?? null,
          authoritySnapshot, authoritySelection, sourceVersions, dataClasses, publicBrowserStartUrls: frozenPublicBrowserStartUrls(input.evidence) } });
      retained = await this.journal.read(owner, run.id);
    }
    await this.requireStampedAuthority(owner, retained);
    const run = retained, frozen = run.frozenInput as RuntimeFrozenInputSnapshot;
    toolScope.frozenInstrumentIds = frozen.payload.holdings.map(item => item.instrumentId);
    toolScope.frozenAccountIds = [...new Set([...frozen.payload.holdings.map(item => item.accountId), ...frozen.payload.cash.map(item => item.accountId)])];
    const scope: AgentToolScope = { owner, runId: run.id, sessionId: row.id, revision: row.revision, leaseToken: '',
      allowedInstrumentIds: frozen.payload.holdings.map(item => item.instrumentId),
      allowedAccountIds: [...new Set([...frozen.payload.holdings.map(item => item.accountId), ...frozen.payload.cash.map(item => item.accountId)])],
      allowedDataClasses: dataClasses, sourceVersions, permissionRevision: row.revision };
    const currentAuthority = async (original: AgentToolScope): Promise<AgentToolScope> => {
      const [current] = await this.db.select().from(councilSessions).where(and(eq(councilSessions.owner, owner),
        eq(councilSessions.id, row.id), isNull(councilSessions.deletedAt)));
      if (!current) throw new Error('RUNTIME_SOURCE_OR_SCOPE_CHANGED');
      const own = current.checkpoint?.simple?.stage === 'independent'
        ? [...input.evidence, ...(current.checkpoint.simple.privateEvidence?.[member.id] ?? [])]
        : [...input.evidence, ...current.evidenceSnapshot];
      const refs = new Map(original.sourceVersions.map(ref => [ref.sourceVersionId, ref]));
      for (const ref of libraryEvidenceReferences(own)) {
        const [version] = await this.db.select().from(dataLibraryVersions).where(and(eq(dataLibraryVersions.owner, owner),
          eq(dataLibraryVersions.id, ref.versionId), eq(dataLibraryVersions.sourceId, ref.sourceId)));
        if (!version) throw new Error('RUNTIME_SOURCE_OR_SCOPE_CHANGED');
        refs.set(version.id, { sourceId: ref.sourceId, sourceVersionId: version.id, contentHash: version.contentHash });
      }
      const policies = await this.db.transaction(tx => assertSourceVersions(tx, owner, [...refs.values()]));
      return { ...original, sourceVersions: [...refs.values()].sort((a, b) => a.sourceVersionId.localeCompare(b.sourceVersionId)),
        allowedDataClasses: [...new Set([...dataClasses, ...policies.flatMap(policy => policy.dataClasses)])].sort() };
    };
    const sessionCurrent = async (): Promise<boolean> => {
      const [current] = await this.db.select({ revision: councilSessions.revision, status: councilSessions.status }).from(councilSessions)
        .where(and(eq(councilSessions.owner, owner), eq(councilSessions.id, row.id), isNull(councilSessions.deletedAt)));
      return current?.revision === row.revision && current.status === 'running';
    };
    const deepVerify = async (descriptor?: AgentToolDescriptor, settlement = false): Promise<void> => {
      await this.db.transaction(async tx => {
        const [current] = await tx.select().from(councilSessions).where(and(eq(councilSessions.owner, owner), eq(councilSessions.id, row.id), isNull(councilSessions.deletedAt)));
        if (!current) throw new Error('RUNTIME_SOURCE_OR_SCOPE_CHANGED');
        const own = current.checkpoint?.simple?.stage === 'independent' ? current.checkpoint.simple.privateEvidence?.[member.id] ?? [] : current.evidenceSnapshot;
        await assertCouncilRosterMember(tx, current, member, [...input.evidence, ...own], descriptor ? [descriptor.connectionId === null ? descriptor.name : descriptor.id] : [], undefined,
          settlement ? { receiptId: run.id } : undefined);
      });
      if (!await this.capabilities.enabled(owner, member.connectionId, member.model)) throw new Error('RUNTIME_CAPABILITY_REVOKED');
      const config = await this.model.resolve(owner, member.connectionId, member.model);
      if (config.connectionConfigHash !== request.connectionConfigHash) throw new Error('MODEL_CONNECTION_CHANGED');
      if (!(settlement ? await sessionCurrent() : await input.shouldContinue()) || !await this.tools.isCurrent(owner, toolScope, settlement)) throw new Error('RUNTIME_SOURCE_OR_SCOPE_CHANGED');
      if (!await libraryEvidenceAvailable(this.db, owner, input.evidence)) throw new Error('RUNTIME_SOURCE_OR_SCOPE_CHANGED');
      const authority = await currentAuthority(scope);
      if (descriptor?.connectionId && !authority.allowedDataClasses.every(kind => descriptor.dataClasses.includes(kind))) {
        throw new Error('TOOL_DATA_EGRESS_NOT_AUTHORIZED');
      }
      await verifyFrozenCouncilDatasets(this.db, owner, frozen);
    };
    const guardSelection = storedGuardSelection(run.policy.authoritySelection);
    const revisionGuard = new CouncilRuntimeGuard(
      () => { if (!guardSelection) throw new Error('RUNTIME_AUTHORITY_SNAPSHOT_REQUIRED');
        return readCouncilGuardSnapshot(this.db, owner, guardSelection); },
      (id, settlement) => deepVerify(id ? request.catalog.descriptors.find(item => item.id === id) : undefined, settlement),
      Math.min(toolScope.expiresAt, row.checkpoint?.teamContext ? Date.parse(row.checkpoint.teamContext.deadlineAt) : Infinity),
      guardSelection ? storedGuardSnapshot(run.policy.authoritySnapshot) : undefined,
    );
    const verify = async (descriptor?: AgentToolDescriptor, settlement = false) => {
      if (!settlement && !await input.shouldContinue()) throw new Error('RUNTIME_SOURCE_OR_SCOPE_CHANGED');
      if (descriptor && !request.catalog.descriptors.some(item => item.id === descriptor.id && canonicalHash(item) === canonicalHash(descriptor))) {
        throw new Error('RUNTIME_SOURCE_OR_SCOPE_CHANGED');
      }
      return revisionGuard.verify(descriptor?.id, settlement);
    };
    const ports: RuntimeLoopPorts = { dispatch: {
      reserve: async (tx, request) => {
        const [current] = await tx.select().from(councilSessions).where(and(eq(councilSessions.owner, owner), eq(councilSessions.id, row.id), isNull(councilSessions.deletedAt)));
        if (!current) throw new Error('RUNTIME_SOURCE_OR_SCOPE_CHANGED');
        const own = current.checkpoint?.simple?.stage === 'independent' ? current.checkpoint.simple.privateEvidence?.[member.id] ?? [] : current.evidenceSnapshot;
        await assertCouncilRosterMember(tx, current, member, [...input.evidence, ...own]);
        return this.dispatch.reserve(tx, request);
      },
      settle: (who, id, usage, failed) => this.dispatch.settle(who, id, usage, failed),
    },
      shouldContinue: input.shouldContinue, assertScope: async (_scope, stage, descriptor) => verify(descriptor, stage === 'accept'),
      tools: {
        invoke: async (descriptor, args, _scope, invocationId, signal) => {
          await verify(descriptor);
          await input.activity(descriptor.name, 'running');
          try {
            let result: unknown;
            const authority = await currentAuthority(_scope);
            if (descriptor.connectionId === null) {
              const raw = await this.tools.call(owner, { ...toolScope, runtimeScope: authority },
                { callId: invocationId, name: descriptor.name, arguments: args }, { signal, shouldContinue: input.shouldContinue,
                  telemetryContext: { runId: run.id, sourceId: row.taskId ?? row.id, parentId: invocationId } });
              if (raw.status === 'cancelled') {
                const timedOut = Boolean(signal?.aborted && signal.reason instanceof Error && signal.reason.name === 'TimeoutError');
                throw new Error(timedOut ? 'RUNTIME_TOOL_TIMEOUT' : raw.errorCode ?? 'RESEARCH_CANCELLED');
              }
              if ((raw.status === 'failed' || raw.status === 'unavailable') && raw.errorCode
                && /^(AGENT_ARCHIVED|AGENT_SOURCE_UNAVAILABLE|TOOL_CAPABILITY_(DISABLED|REVOKED|REVISION_CHANGED|DATA_NOT_AUTHORIZED))$/u.test(raw.errorCode)) {
                throw new Error(raw.errorCode);
              }
              result = this.tools.runtimeEnvelope(raw, invocationId);
            } else {
              if (!authority.allowedDataClasses.every(kind => descriptor.dataClasses.includes(kind))) throw new Error('TOOL_DATA_EGRESS_NOT_AUTHORIZED');
              const remote = await this.connections.invokeFrozen(owner, descriptor, request.catalog.connectionRevisions[descriptor.connectionId], args,
                { invocationId, signal, beforeDispatch: () => verify(descriptor) });
              if (remote.receipt.state !== 'completed') throw new Error('TOOL_PROVIDER_RESULT_UNKNOWN');
              const accepted = await this.tools.acceptExternalResult(owner, toolScope, descriptor, {
                status: 'succeeded', data: { output: remote.output, dataAsOf: remote.dataAsOf, providerReceipt: remote.receipt },
                sources: [{ title: descriptor.name, fetchedAt: remote.observedAt }], asOf: remote.observedAt, truncated: false });
              result = { ...this.tools.runtimeEnvelope(accepted, invocationId), usage: remote.usage ?? null };
            }
            await input.activity(descriptor.name, 'succeeded'); return result;
          } catch (error) { await input.activity(descriptor.name, 'failed'); throw error; }
        },
        receipts: {
          beforeDispatch: async (tx, invocation) => {
            await assertCouncilRosterMember(tx, row, member, input.evidence,
              [invocation.descriptor.connectionId === null ? invocation.descriptor.name : invocation.descriptor.id]);
            await this.toolBudgets.reserve(owner, run.id, invocation.invocationId,
            { quantity: 1, unit: 'calls', priceVersion: 'operation-only-v1' }, tx); },
          received: async (who, invocationId) => this.toolBudgets.settle(who, invocationId, 1),
          unknown: async (who, invocationId) => this.toolBudgets.markUnknown(who, invocationId),
        },
      },
      approvals: { park: async batch => {
        const approvalScope = await currentAuthority(batch.scope);
        const previews: Array<{ call: typeof batch.calls[number]; preview: ToolActionPreview }> = [];
        for (const call of batch.calls) {
          let preview = await this.actions.findCall(owner, run.id, batch.stepId, call.id);
          const descriptor = request.catalog.descriptors.find(tool => tool.id === call.toolId)!;
          if (!preview) {
            const [connection] = await this.db.select().from(toolConnections).where(and(eq(toolConnections.owner, owner), eq(toolConnections.id, descriptor.connectionId!)));
            if (!connection) throw new Error('TOOL_CONNECTION_UNAVAILABLE');
            const accountId = connection.providerConfig?.connectedAccountId ?? connection.id;
            const target = String(call.arguments.to ?? call.arguments.recipient ?? call.arguments.page_id ?? call.arguments.parent_id ?? descriptor.name).slice(0, 4000);
            preview = await this.actions.prepare(owner, { runId: run.id, stepId: batch.stepId, toolCallId: call.id, descriptor,
              connectionRevision: request.catalog.connectionRevisions[descriptor.connectionId!], args: call.arguments, scope: approvalScope,
              accountId, target, attachments: [], costLimit: { maxCalls: 1, maxAmount: null, currency: null }, resourceVersion: null }, true);
          }
          if (preview.state === 'redacted') throw new Error('TOOL_ACTION_SOURCE_OR_APPROVAL_UNAVAILABLE');
          previews.push({ call, preview });
        }
        if (previews.some(item => !['approved', 'rejected', 'completed'].includes(item.preview.state))) {
          return { status: 'waiting_approval', results: [] };
        }
        const results: Array<{ call: typeof batch.calls[number]; result: unknown }> = [];
        for (const item of previews) {
          if (item.preview.state === 'rejected') {
            results.push({
              call: item.call,
              result: {
                toolCallId: item.call.id,
                toolId: item.preview.descriptor.id,
                status: 'failed',
                error: {
                  code: 'USER_REJECTED_ACTION',
                  message: 'User rejected this write action preview. Adjust your plan or finish without executing this external write.',
                  retryable: false,
                },
              },
            });
            continue;
          }
          const descriptor = item.preview.descriptor;
          const saved = await this.invocations.execute({ owner, runId: run.id, stepId: batch.stepId, leaseToken: batch.scope.leaseToken,
            descriptor, call: { ...item.call, arguments: item.preview.args } }, async invocationId => {
            const result = await this.connections.invokeFrozen(owner, descriptor, item.preview.connectionRevision, item.preview.args,
              { invocationId, beforeDispatch: () => verify(descriptor) });
            if (result.receipt.state !== 'completed') throw new Error('TOOL_ACTION_PROVIDER_UNKNOWN');
            const envelope = this.tools.runtimeEnvelope({ status: 'succeeded', data: { output: result.output,
              dataAsOf: result.dataAsOf, providerReceipt: result.receipt }, sources: [{ title: descriptor.name, fetchedAt: result.observedAt }],
              asOf: result.observedAt, truncated: false }, invocationId);
            return { ...envelope, usage: result.usage ?? null, effectivePayloadHash: item.preview.payloadHash, effectiveArguments: item.preview.args };
          }, { ...ports.tools.receipts,
            authorizeWrite: async (tx, invocation) => { await this.actions.claimInTransaction(tx, { owner, runId: run.id, stepId: batch.stepId,
              toolCallId: item.call.id, invocationId: invocation.invocationId, toolId: descriptor.id,
              argumentsHash: canonicalHash(item.preview.args), catalogVersionId: descriptor.catalogVersionId,
              connectionRevision: item.preview.connectionRevision, scope: { ...approvalScope, leaseToken: batch.scope.leaseToken } }); },
            received: async (who, id, result) => { await ports.tools.receipts?.received?.(who, id, result); await this.actions.settle(who, id, { state: 'completed' }); },
            unknown: async (who, id) => { await ports.tools.receipts?.unknown?.(who, id); await this.actions.settle(who, id, { state: 'unknown' }); },
          });
          results.push({ call: item.call, result: saved.result });
        }
        return { status: 'completed', results };
      } },
    };
    let sources: CouncilEvidence[] = [];
    const runtime = new ResearchRuntimeService(this.journal, this.model, this.invocations, ports);
    let result: Awaited<ReturnType<ResearchRuntimeService['execute']>>;
    try { result = await runtime.execute({ owner, runId: run.id, modelRequest: request, scope,
      streamObserver: new CouncilStreamService(this.db).observer(owner, row.id, row.revision, member.id, () => verify(undefined, false)),
      validateFinal: async text => {
        await verify(undefined, true);
        const [current] = await this.db.select().from(councilSessions).where(and(eq(councilSessions.owner, owner), eq(councilSessions.id, row.id), isNull(councilSessions.deletedAt)));
        if (!current) throw new Error('RUNTIME_SOURCE_OR_SCOPE_CHANGED');
        const available = current.checkpoint?.simple?.stage === 'independent'
          ? [...input.evidence, ...(current.checkpoint.simple.privateEvidence?.[member.id] ?? [])]
          : [...input.evidence, ...current.evidenceSnapshot];
        const unique = [...new Map(available.map(item => [item.id, item])).values()];
        const last = (await this.journal.read(owner, run.id)).steps.at(-1);
        if (!last) throw new Error('RUNTIME_RESPONSE_REQUIRED');
        sources = await this.journal.freezeEvidence(owner, run.id, last.id, unique);
        if (!await libraryEvidenceAvailable(this.db, owner, sources)) throw new Error('RUNTIME_SOURCE_OR_SCOPE_CHANGED');
        await this.db.transaction(tx => assertCouncilRosterMember(tx, current, member, sources, [], undefined, { receiptId: run.id }));
        await input.validate(text, sources);
      } }); } catch {
      throw new ResearchRuntimeSuspended(run.id, (await this.journal.read(owner, run.id)).state);
    }
    if (result.status !== 'accepted' || !result.text) {
      const usage = await this.collectRunUsage(owner, run.id);
      throw new ResearchRuntimeSuspended(run.id, result.status, result.code, usage.tokens, usage.usageUnknown);
    }
    const { tokens, usageUnknown } = await this.collectRunUsage(owner, run.id);
    return { text: result.text, sources, runId: run.id, tokens, usageUnknown };
  }

  private async collectRunUsage(owner: string, runId: string): Promise<{ tokens: number; usageUnknown: boolean }> {
    const finished = await this.journal.read(owner, runId);
    let tokens = 0, usageUnknown = false;
    for (const step of finished.steps) {
      if (!step.responseEnc) {
        if (step.state !== 'failed') usageUnknown = true;
        continue;
      }
      const response = await this.journal.response(owner, runId, step.id) as {
        usage?: { inputTokens: number | null; outputTokens: number | null; totalTokens: number | null } | null;
      };
      const usage = response.usage;
      if (!usage || !Number.isSafeInteger(usage.inputTokens) || usage.inputTokens === null || usage.inputTokens <= 0
        || !Number.isSafeInteger(usage.outputTokens) || usage.outputTokens === null || usage.outputTokens < 0
        || !Number.isSafeInteger(usage.totalTokens) || usage.totalTokens === null || usage.totalTokens < usage.inputTokens + usage.outputTokens) usageUnknown = true;
      else tokens += usage.totalTokens;
    }
    return { tokens, usageUnknown };
  }

  async recordWorkflowSuspension(owner: string, row: Session, error: ResearchRuntimeSuspended): Promise<void> {
    if (['failed', 'cancelled', 'accepted', 'settled_unknown'].includes(error.state)) return;
    const pending = await this.pending(owner, error.runId);
    await this.db.transaction(async tx => {
      const [current] = await tx.select().from(councilSessions).where(and(isNull(councilSessions.deletedAt),
        eq(councilSessions.owner, owner), eq(councilSessions.id, row.id))).for('update');
      if (!current?.checkpoint || current.revision !== row.revision || current.checkpoint.cycleId !== row.checkpoint?.cycleId) return;
      const runtimePending = [...(current.checkpoint.runtimePending ?? []).filter(item => item.runId !== pending.runId), pending];
      await tx.update(councilSessions).set({ checkpoint: { ...current.checkpoint, runtimePending }, updatedAt: new Date() })
        .where(eq(councilSessions.id, row.id));
    });
  }

  async executeWorkflowTask(input: {
    owner: string; row: Session; task: ResearchTask; attempt: ResearchTaskAttempt; tasks: ResearchTask[];
    member: CouncilMember; prompt: ModelMessage[]; context: Record<string, unknown>; evidence: CouncilEvidence[];
    shouldContinue(): Promise<boolean>; onRunCreated?(runId: string): Promise<void>;
    validate(text: string, evidence: CouncilEvidence[]): Promise<void>;
    activity(name: string, state: 'running' | 'succeeded' | 'failed'): Promise<void>;
  }): Promise<{ text: string; sources: CouncilEvidence[]; runId: string; tokens: number; usageUnknown: boolean }> {
    const { owner, row, task, attempt, member } = input;
    if (!row.checkpoint?.workflow || attempt.kind !== 'work') throw new Error('RUNTIME_WORKFLOW_TASK_REQUIRED');
    const teamContext = row.checkpoint.teamContext;
    const workKey = task.workKey ?? undefined;
    const identity = this.workflowIdentity(owner, row, member, task, attempt);
    const toolScope: ResearchToolScope = {
      sessionId: row.id, revision: row.revision, memberId: member.id, memberName: member.name,
      managedRuntime: true, turn: task.position, ticker: row.ticker, language: row.language,
      webResearch: Boolean(row.profileSnapshot.council?.webResearch), expiresAt: Date.now() + 30 * 60_000,
      attemptId: attempt.id, ...(teamContext ? { teamId: teamContext.teamId } : {}),
    };
    let retained = await this.journal.find(identity);
    if (retained) await this.requireStampedAuthority(owner, retained);
    let request: ModelStepRequest;
    let dataClasses: AgentDataClass[] = [
      'public',
      ...(input.evidence.some(item => item.sourceName === 'Frozen owner context') ? ['portfolio' as const] : []),
      ...(input.evidence.some(item => item.libraryReferences?.length || item.agentMemory
        || item.sourceReferences?.length || item.sourceName === 'Explicit team source version') ? ['private_material' as const] : []),
    ];
    let sourceVersions: AgentToolScope['sourceVersions'] = [];
    for (const ref of libraryEvidenceReferences(input.evidence)) {
      const [version] = await this.db.select().from(dataLibraryVersions).where(and(eq(dataLibraryVersions.owner, owner),
        eq(dataLibraryVersions.id, ref.versionId), eq(dataLibraryVersions.sourceId, ref.sourceId)));
      if (!version) throw new Error('RUNTIME_SOURCE_OR_SCOPE_CHANGED');
      sourceVersions.push({ sourceId: ref.sourceId, sourceVersionId: ref.versionId, contentHash: version.contentHash });
    }
    if (retained) {
      if (!retained.initialRequest) throw new Error('RUNTIME_INITIAL_REQUEST_UNAVAILABLE');
      request = retained.initialRequest as ModelStepRequest;
      sourceVersions = retained.policy.sourceVersions as AgentToolScope['sourceVersions'];
      dataClasses = retained.policy.dataClasses as AgentDataClass[];
    } else {
      const choices = await this.db.execute(sql`select model_config from agent_runtime_execution_routes
        where owner=${owner} and identity_hash=${canonicalHash(identity)} and route <> 'legacy'`);
      const config = choices[0]?.model_config as Awaited<ReturnType<ModelStepService['resolve']>> | undefined;
      if (!config) throw new Error('RUNTIME_EXECUTION_ROUTE_REQUIRED');
      const budget = await this.budgets.getSettings(owner);
      const bundle = await this.tools.bundle(owner, toolScope), external = await this.connections.freezeCatalog(owner);
      const builtin: AgentToolDescriptor[] = bundle.descriptors
        .filter(tool => (tool.effect ?? 'read') !== 'external_write')
        .map(tool => ({
          id: `builtin:${tool.name}`, connectionId: null, catalogVersionId: 'builtin-research-v1',
          schemaHash: canonicalHash(tool.inputSchema), name: tool.name, description: tool.description,
          inputSchema: tool.inputSchema, effect: tool.effect ?? 'read',
          dataClasses: tool.name.includes('library') || tool.name.includes('browser') ? ['private_material'] : ['public'],
          timeoutMs: tool.timeoutMs ?? 60_000, maxOutputBytes: tool.maxOutputBytes ?? 24_000,
          supportsCancellation: ['browser_research', 'read_browser_source', 'run_statistics', 'run_backtest'].includes(tool.name),
          supportsStatusLookup: false, remoteIdempotency: 'unsupported',
        }));
      const granted = external.descriptors.filter(tool =>
        tool.effect !== 'external_write' && dataClasses.every(kind => tool.dataClasses.includes(kind)));
      const canonicalToolId = (id: string): string => id.startsWith('builtin:') ? id.slice(8) : id;
      const candidates = [...builtin, ...granted];
      const rosterPermitted = new Set(await this.db.transaction(tx =>
        councilRosterToolIds(tx, row, member, candidates.map(tool => tool.connectionId === null ? tool.name : tool.id), workKey)));
      const teamMember = teamContext?.members.find(item => item.memberId === member.id);
      const teamAllowed = teamContext ? new Set((teamMember?.allowedToolIds ?? []).map(canonicalToolId)) : null;
      const selected = candidates.filter(tool => {
        const rawId = tool.connectionId === null ? tool.name : tool.id;
        if (!rosterPermitted.has(rawId)) return false;
        if (teamAllowed && !teamAllowed.has(canonicalToolId(rawId))) return false;
        return true;
      });
      const catalog = catalogSnapshot(selected, external.connectionRevisions);
      request = {
        ...config, owner, connectionRevision: 1,
        maxOutputTokens: budget.enabled ? Math.min(2400, budget.maxOutputTokens) : 2400,
        timeoutMs: 120_000, catalog,
        messages: [
          ...input.prompt.filter(message => message.role === 'system'),
          {
            role: 'user',
            content: 'Use the complete immutable workflow task context in the protected frozen-input message. Call available read-only research tools when needed to verify financial figures, library sources or valuation inputs, record unverified or missing facts in gaps without inventing numbers, and return only the required deliverable JSON.',
          },
        ],
      };
      request.promptVersion = registeredWorkflowPrompt(task.key).promptVersion;
      request.promptPrefixVersion = 1;
      const sourceVersionKeys = `{${sourceVersions.map(item => item.sourceVersionId).join(',')}}`;
      const datasetIds = sourceVersions.length ? await this.db.execute(sql`SELECT id FROM research_dataset_versions
        WHERE owner=${owner} AND source_version_id=ANY(${sourceVersionKeys}::uuid[])`) : [];
      const authoritySelection = await selectCouncilGuardDependencies(this.db, owner, {
        sessionId: row.id, scopeKind: 'workflow', defaultModelSettings: !request.connectionId, model: request.model, configHash: request.connectionConfigHash ?? '',
        ids: councilGuardIds({
          sessionId: row.id, connectionId: request.connectionId,
          member: { agentId: member.rosterAgentId, versionId: member.rosterAgentVersionId },
          attemptId: toolScope.attemptId, sourceVersions, datasets: datasetIds,
          references: row.resolvedReferences,
          evidence: input.evidence.map(item => ({ libraryReferences: item.libraryReferences,
            sourceReferences: item.sourceReferences, memorySources: item.agentMemory?.sourceRefs })),
          catalog: request.catalog.descriptors.map(item => ({ connectionId: item.connectionId, versionId: item.catalogVersionId })),
          team: row.checkpoint?.teamContext ? {
            teamId: row.checkpoint.teamContext.teamId, commissionId: row.checkpoint.teamContext.commissionId,
            bindingId: row.checkpoint.teamContext.bindingId,
            members: row.checkpoint.teamContext.members.map(item => ({
              agentId: item.rosterAgentId, versionId: item.rosterAgentVersionId,
              connectionId: item.executor.executionMode === 'local' ? undefined : item.executor.connectionId, grantIds: item.sourceGrantIds,
            })),
            inputRefs: row.checkpoint.teamContext.inputSnapshot.inputRefs,
            workInputs: row.checkpoint.teamContext.plan.work.flatMap(item => item.inputRefs),
          } : undefined,
          workflowTaskId: task.id, workflowAttemptId: attempt.id,
        }),
      });
      const authoritySnapshot = await readCouncilGuardSnapshot(this.db, owner, authoritySelection);
      const frozenInput = freezeCouncilInput(input.evidence, input.context);
      for (const ref of sourceVersions) {
        const datasets = await this.db.select().from(researchDatasetVersions).where(and(
          eq(researchDatasetVersions.owner, owner), eq(researchDatasetVersions.sourceVersionId, ref.sourceVersionId)));
        for (const dataset of datasets) {
          const saved = await this.db.transaction(tx => readDataset(tx, owner, dataset.id));
          if (dataset.contentHash !== datasetContentHash(saved.metadata, saved.rows)) throw new Error('RUNTIME_DATASET_CHANGED');
          frozenInput.datasets.push({ datasetVersionId: dataset.id, contentHash: dataset.contentHash });
          frozenInput.datasetVersionIds.push(dataset.id);
          frozenInput.payload.sourcePayloads.push({ datasetVersionId: dataset.id, contentHash: dataset.contentHash,
            storageRef: dataset.metadata.storageRef, sourceVersionId: ref.sourceVersionId });
        }
      }
      frozenInput.payloadHash = canonicalHash(frozenInput.payload);
      if (frozenInput.datasetVersionIds.some(id => !authoritySelection.ids.includes(id))) throw new Error('RUNTIME_SOURCE_OR_SCOPE_CHANGED');
      if (canonicalHash(authoritySnapshot) !== canonicalHash(await readCouncilGuardSnapshot(this.db, owner, authoritySelection))) {
        throw new Error('RUNTIME_SOURCE_OR_SCOPE_CHANGED');
      }
      const run = await this.journal.create({
        identity, driver: 'controlled', frozenInput, initialRequest: request,
        policy: {
          loopOwner: 'runtime', maxModelRequestsPerStep: 1, sdkRetries: 0, sdkToolExecution: false, sdkToolApproval: false,
          providerExecutedWrites: false, fallback: null, maxSteps: 6, maxTools: 24,
          workflowTaskId: task.id, workflowAttemptId: attempt.id, workKey: task.workKey ?? task.key,
          authoritySnapshot, authoritySelection, sourceVersions, dataClasses, publicBrowserStartUrls: frozenPublicBrowserStartUrls(input.evidence),
        },
      });
      retained = await this.journal.read(owner, run.id);
    }
    await this.requireStampedAuthority(owner, retained);
    const run = retained, frozen = run.frozenInput as RuntimeFrozenInputSnapshot;
    await input.onRunCreated?.(run.id);
    toolScope.frozenInstrumentIds = frozen.payload.holdings.map(item => item.instrumentId);
    toolScope.frozenAccountIds = [...new Set([...frozen.payload.holdings.map(item => item.accountId), ...frozen.payload.cash.map(item => item.accountId)])];
    const scope: AgentToolScope = {
      owner, runId: run.id, sessionId: row.id, revision: row.revision, leaseToken: '',
      allowedInstrumentIds: frozen.payload.holdings.map(item => item.instrumentId),
      allowedAccountIds: [...new Set([...frozen.payload.holdings.map(item => item.accountId), ...frozen.payload.cash.map(item => item.accountId)])],
      allowedDataClasses: dataClasses, sourceVersions, permissionRevision: row.revision,
    };
    const visibleFromSession = (snapshot: CouncilEvidence[]): CouncilEvidence[] =>
      teamContext && workKey ? teamVisibleEvidence(teamContext, workKey, input.tasks, snapshot) : snapshot;
    const currentAuthority = async (original: AgentToolScope): Promise<AgentToolScope> => {
      const [current] = await this.db.select().from(councilSessions).where(and(eq(councilSessions.owner, owner),
        eq(councilSessions.id, row.id), isNull(councilSessions.deletedAt)));
      if (!current) throw new Error('RUNTIME_SOURCE_OR_SCOPE_CHANGED');
      const own = [...input.evidence, ...visibleFromSession(current.evidenceSnapshot)];
      const refs = new Map(original.sourceVersions.map(ref => [ref.sourceVersionId, ref]));
      for (const ref of libraryEvidenceReferences(own)) {
        const [version] = await this.db.select().from(dataLibraryVersions).where(and(eq(dataLibraryVersions.owner, owner),
          eq(dataLibraryVersions.id, ref.versionId), eq(dataLibraryVersions.sourceId, ref.sourceId)));
        if (!version) throw new Error('RUNTIME_SOURCE_OR_SCOPE_CHANGED');
        refs.set(version.id, { sourceId: ref.sourceId, sourceVersionId: version.id, contentHash: version.contentHash });
      }
      const policies = await this.db.transaction(tx => assertSourceVersions(tx, owner, [...refs.values()]));
      return { ...original, sourceVersions: [...refs.values()].sort((a, b) => a.sourceVersionId.localeCompare(b.sourceVersionId)),
        allowedDataClasses: [...new Set([...dataClasses, ...policies.flatMap(policy => policy.dataClasses)])].sort() };
    };
    const sessionCurrent = async (allowPublication = false): Promise<boolean> => {
      const [current] = await this.db.select({ revision: councilSessions.revision, status: councilSessions.status }).from(councilSessions)
        .where(and(eq(councilSessions.owner, owner), eq(councilSessions.id, row.id), isNull(councilSessions.deletedAt)));
      if (current?.revision !== row.revision || current.status !== 'running') return false;
      if (teamContext) {
        try { await assertTeamExecutionFence(this.db, owner, teamContext, { allowPublication }); }
        catch { return false; }
      }
      return true;
    };
    const deepVerify = async (descriptor?: AgentToolDescriptor, settlement = false): Promise<void> => {
      await this.db.transaction(async tx => {
        const [current] = await tx.select().from(councilSessions).where(and(eq(councilSessions.owner, owner),
          eq(councilSessions.id, row.id), isNull(councilSessions.deletedAt)));
        if (!current) throw new Error('RUNTIME_SOURCE_OR_SCOPE_CHANGED');
        if (current.checkpoint?.teamContext) {
          await assertTeamExecutionFence(tx, owner, current.checkpoint.teamContext, { allowPublication: settlement });
        }
        const own = visibleFromSession(current.evidenceSnapshot);
        await assertCouncilRosterMember(tx, current, member, [...input.evidence, ...own],
          descriptor ? [descriptor.connectionId === null ? descriptor.name : descriptor.id] : [],
          workKey, settlement ? { receiptId: run.id, workKey } : undefined);
      });
      if (!await this.capabilities.enabled(owner, member.connectionId, member.model)) throw new Error('RUNTIME_CAPABILITY_REVOKED');
      const config = await this.model.resolve(owner, member.connectionId, member.model);
      if (config.connectionConfigHash !== request.connectionConfigHash) throw new Error('MODEL_CONNECTION_CHANGED');
      if (!(settlement ? await sessionCurrent(true) : await input.shouldContinue()) || !await this.tools.isCurrent(owner, toolScope, settlement)) {
        throw new Error('RUNTIME_SOURCE_OR_SCOPE_CHANGED');
      }
      if (!await libraryEvidenceAvailable(this.db, owner, input.evidence)) throw new Error('RUNTIME_SOURCE_OR_SCOPE_CHANGED');
      const authority = await currentAuthority(scope);
      if (descriptor?.connectionId && !authority.allowedDataClasses.every(kind => descriptor.dataClasses.includes(kind))) {
        throw new Error('TOOL_DATA_EGRESS_NOT_AUTHORIZED');
      }
      await verifyFrozenCouncilDatasets(this.db, owner, frozen);
    };
    const guardSelection = storedGuardSelection(run.policy.authoritySelection);
    const revisionGuard = new CouncilRuntimeGuard(
      () => { if (!guardSelection) throw new Error('RUNTIME_AUTHORITY_SNAPSHOT_REQUIRED');
        return readCouncilGuardSnapshot(this.db, owner, guardSelection); },
      (id, settlement) => deepVerify(id ? request.catalog.descriptors.find(item => item.id === id) : undefined, settlement),
      Math.min(toolScope.expiresAt, row.checkpoint?.teamContext ? Date.parse(row.checkpoint.teamContext.deadlineAt) : Infinity),
      guardSelection ? storedGuardSnapshot(run.policy.authoritySnapshot) : undefined,
    );
    const verify = async (descriptor?: AgentToolDescriptor, settlement = false) => {
      if (!settlement && !await input.shouldContinue()) throw new Error('RUNTIME_SOURCE_OR_SCOPE_CHANGED');
      if (descriptor && !request.catalog.descriptors.some(item => item.id === descriptor.id && canonicalHash(item) === canonicalHash(descriptor))) {
        throw new Error('RUNTIME_SOURCE_OR_SCOPE_CHANGED');
      }
      return revisionGuard.verify(descriptor?.id, settlement);
    };
    const ports: RuntimeLoopPorts = {
      dispatch: {
        reserve: async (tx, dispatchReq) => {
          if (teamContext) {
            await lockTeamOwner(tx, owner);
            await assertTeamExecutionInTransaction(tx, owner, teamContext);
            const [commission] = await tx.select().from(teamCommissions).where(and(
              eq(teamCommissions.ownerId, owner), eq(teamCommissions.id, teamContext.commissionId))).for('update');
            if (!commission) throw new ConflictException('TEAM_REFERENCE_NOT_FOUND');
            const callsUsed = await tx.execute(sql`SELECT count(*)::int AS used FROM llm_budget_usage
              WHERE owner=${owner} AND task_id=${commission.rootBudgetTaskId} AND dispatch_key IS DISTINCT FROM ${dispatchReq.dispatchKey}`);
            if (Number(callsUsed[0]?.used ?? 0) >= commission.budgetLimit.callLimit) {
              throw new ConflictException('TEAM_BUDGET_BLOCKED');
            }
            if (commission.budgetLimit.ceiling.amount !== null) {
              const frozenRates = commission.inputSnapshot.costRates as { inputUsdPerMillion: string; outputUsdPerMillion: string } | null;
              if (!frozenRates) throw new ConflictException('TEAM_BUDGET_BLOCKED');
              const costs = await tx.execute(sql`SELECT s.input_usd_per_million IS NULL OR s.output_usd_per_million IS NULL AS unknown,
                s.input_usd_per_million IS DISTINCT FROM ${frozenRates.inputUsdPerMillion}::numeric OR s.output_usd_per_million IS DISTINCT FROM ${frozenRates.outputUsdPerMillion}::numeric AS rates_changed,
                coalesce((SELECT sum((u.input_tokens*s.input_usd_per_million+
                  CASE WHEN u.status IN ('reserved','failed_unknown') THEN u.max_output_tokens ELSE u.output_tokens END*s.output_usd_per_million)/1000000)
                  FROM llm_budget_usage u WHERE u.owner=s.owner AND u.task_id=${commission.rootBudgetTaskId}),0) > ${commission.budgetLimit.ceiling.amount}::numeric AS blocked
                FROM (SELECT ${owner}::uuid AS owner) o LEFT JOIN llm_budget_settings s ON s.owner=o.owner`);
              if (costs[0]?.unknown !== false || costs[0]?.blocked === true || costs[0]?.rates_changed === true) {
                throw new ConflictException('TEAM_BUDGET_BLOCKED');
              }
            }
          }
          const [current] = await tx.select().from(councilSessions).where(and(eq(councilSessions.owner, owner),
            eq(councilSessions.id, row.id), isNull(councilSessions.deletedAt)));
          if (!current) throw new Error('RUNTIME_SOURCE_OR_SCOPE_CHANGED');
          const own = visibleFromSession(current.evidenceSnapshot);
          await assertCouncilRosterMember(tx, current, member, [...input.evidence, ...own], [], workKey);
          return this.dispatch.reserve(tx, dispatchReq);
        },
        settle: (who, id, usage, failed) => this.dispatch.settle(who, id, usage, failed),
      },
      shouldContinue: input.shouldContinue,
      assertScope: async (_scope, stage, descriptor) => verify(descriptor, stage === 'accept'),
      tools: {
        invoke: async (descriptor, args, _scope, invocationId, signal) => {
          if (descriptor.effect === 'external_write') throw new Error('WORKFLOW_EXTERNAL_WRITE_FORBIDDEN');
          await verify(descriptor);
          await input.activity(descriptor.name, 'running');
          try {
            let result: unknown;
            const authority = await currentAuthority(_scope);
            if (descriptor.connectionId === null) {
              const raw = await this.tools.call(owner, { ...toolScope, runtimeScope: authority },
                { callId: invocationId, name: descriptor.name, arguments: args },
                { signal, shouldContinue: input.shouldContinue,
                  telemetryContext: { runId: run.id, sourceId: row.taskId ?? row.id, parentId: invocationId } });
              if (raw.status === 'cancelled') {
                const timedOut = Boolean(signal?.aborted && signal.reason instanceof Error && signal.reason.name === 'TimeoutError');
                throw new Error(timedOut ? 'RUNTIME_TOOL_TIMEOUT' : raw.errorCode ?? 'RESEARCH_CANCELLED');
              }
              if ((raw.status === 'failed' || raw.status === 'unavailable') && raw.errorCode
                && /^(AGENT_ARCHIVED|AGENT_SOURCE_UNAVAILABLE|TOOL_CAPABILITY_(DISABLED|REVOKED|REVISION_CHANGED|DATA_NOT_AUTHORIZED))$/u.test(raw.errorCode)) {
                throw new Error(raw.errorCode);
              }
              result = this.tools.runtimeEnvelope(raw, invocationId);
            } else {
              if (!authority.allowedDataClasses.every(kind => descriptor.dataClasses.includes(kind))) {
                throw new Error('TOOL_DATA_EGRESS_NOT_AUTHORIZED');
              }
              const remote = await this.connections.invokeFrozen(owner, descriptor,
                request.catalog.connectionRevisions[descriptor.connectionId], args,
                { invocationId, signal, beforeDispatch: () => verify(descriptor) });
              if (remote.receipt.state !== 'completed') throw new Error('TOOL_PROVIDER_RESULT_UNKNOWN');
              const accepted = await this.tools.acceptExternalResult(owner, toolScope, descriptor, {
                status: 'succeeded', data: { output: remote.output, dataAsOf: remote.dataAsOf, providerReceipt: remote.receipt },
                sources: [{ title: descriptor.name, fetchedAt: remote.observedAt }], asOf: remote.observedAt, truncated: false,
              });
              result = { ...this.tools.runtimeEnvelope(accepted, invocationId), usage: remote.usage ?? null };
            }
            await input.activity(descriptor.name, 'succeeded');
            return result;
          } catch (error) {
            await input.activity(descriptor.name, 'failed');
            throw error;
          }
        },
        receipts: {
          beforeDispatch: async (tx, invocation) => {
            if (teamContext) await assertTeamExecutionFence(tx, owner, teamContext);
            await assertCouncilRosterMember(tx, row, member, input.evidence,
              [invocation.descriptor.connectionId === null ? invocation.descriptor.name : invocation.descriptor.id], workKey);
            await this.toolBudgets.reserve(owner, run.id, invocation.invocationId,
              { quantity: 1, unit: 'calls', priceVersion: 'operation-only-v1' }, tx);
          },
          received: async (who, invocationId) => this.toolBudgets.settle(who, invocationId, 1),
          unknown: async (who, invocationId) => this.toolBudgets.markUnknown(who, invocationId),
        },
      },
      approvals: {
        park: async () => { throw new Error('WORKFLOW_EXTERNAL_WRITE_FORBIDDEN'); },
      },
    };
    let sources: CouncilEvidence[] = [];
    const runtime = new ResearchRuntimeService(this.journal, this.model, this.invocations, ports);
    let result: Awaited<ReturnType<ResearchRuntimeService['execute']>>;
    try {
      result = await runtime.execute({
        owner, runId: run.id, modelRequest: request, scope,
      streamObserver: new CouncilStreamService(this.db).observer(owner, row.id, row.revision, member.id, () => verify(undefined, false)),
        validateFinal: async text => {
          await verify(undefined, true);
          const [current] = await this.db.select().from(councilSessions).where(and(eq(councilSessions.owner, owner),
            eq(councilSessions.id, row.id), isNull(councilSessions.deletedAt)));
          if (!current) throw new Error('RUNTIME_SOURCE_OR_SCOPE_CHANGED');
          const available = [...input.evidence, ...visibleFromSession(current.evidenceSnapshot)];
          const unique = [...new Map(available.map(item => [item.id, item])).values()];
          const last = (await this.journal.read(owner, run.id)).steps.at(-1);
          if (!last) throw new Error('RUNTIME_RESPONSE_REQUIRED');
          sources = await this.journal.freezeEvidence(owner, run.id, last.id, unique);
          if (!await libraryEvidenceAvailable(this.db, owner, sources)) throw new Error('RUNTIME_SOURCE_OR_SCOPE_CHANGED');
          await this.db.transaction(async tx => {
            if (current.checkpoint?.teamContext) {
              await assertTeamExecutionFence(tx, owner, current.checkpoint.teamContext, { allowPublication: true });
            }
            await assertCouncilRosterMember(tx, current, member, sources, [], workKey, { receiptId: run.id, workKey });
          });
          await input.validate(text, sources);
        },
      });
    } catch {
      const state = (await this.journal.read(owner, run.id)).state;
      const usage = await this.collectRunUsage(owner, run.id).catch(() => ({ tokens: undefined, usageUnknown: true }));
      throw new ResearchRuntimeSuspended(run.id, state, undefined, usage.tokens, usage.usageUnknown);
    }
    if (result.status !== 'accepted' || !result.text) {
      const usage = await this.collectRunUsage(owner, run.id);
      throw new ResearchRuntimeSuspended(run.id, result.status, result.code, usage.tokens, usage.usageUnknown);
    }
    const { tokens, usageUnknown } = await this.collectRunUsage(owner, run.id);
    return { text: result.text, sources, runId: run.id, tokens, usageUnknown };
  }
}

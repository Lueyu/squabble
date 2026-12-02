import 'reflect-metadata';
import assert from 'node:assert/strict';
import { ConflictException } from '@nestjs/common';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { resolve, relative } from 'node:path';
import { performance } from 'node:perf_hooks';
import { AsyncLocalStorage } from 'node:async_hooks';
import { transformSync } from 'esbuild';
import { DriverSqlOwnership } from './driver-sql-ownership';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { CouncilToolRuntimeService } from '../../../server/modules/council/council-tool-runtime.service';
import { ResearchRuntimeService } from '../../../server/modules/research-runtime/research-runtime.service';
import { RuntimeJournalService } from '../../../server/modules/research-runtime/runtime-journal.service';
import { RuntimeInvocationsService } from '../../../server/modules/research-runtime/runtime-invocations.service';
import { RuntimeDispatchService } from '../../../server/modules/research-runtime/runtime-dispatch.service';
import { ModelCapabilityService } from '../../../server/modules/research-runtime/model-capability.service';
import { ModelStepService } from '../../../server/modules/research-core/model-step.service';
import { AiSdkModelAdapter } from '../../../server/modules/research-core/ai-sdk-model.adapter';
import { LlmBudgetService } from '../../../server/modules/llm-budget/llm-budget.service';
import { ResearchToolsService } from '../../../server/modules/research-tools/research-tools.service';
import { ToolConnectionsService } from '../../../server/modules/tool-connections/tool-connections.service';
import { ToolBudgetService } from '../../../server/modules/tool-connections/tool-budget.service';
import { ToolActionsService } from '../../../server/modules/tool-actions/tool-actions.service';
import { SettingsService } from '../../../server/modules/settings/settings.service';
import { ModelConnectionsService } from '../../../server/modules/settings/model-connections.service';
import { encryptSecret, decryptSecret } from '../../../server/modules/settings/settings-security';
import { DataDatasetService } from '../../../server/modules/data-library/data-dataset.service';
import { canonicalHash } from '../../../server/common/agent-contract';
import { CouncilWorkflowExecutor } from '../../../server/modules/council/council.workflow-executor';
import { newCheckpoint } from '../../../server/modules/council/council.dialogue';
import { normalizeBuilderConfig } from '../../../server/modules/paper-trading/agent-builder.rules';
import { councilSessions } from '../../../server/database/council.schema';
import { councilResearchTasks } from '../../../server/database/research-workflow.schema';
import { modelConnections } from '../../../server/database/model-connections.schema';
import type { CouncilMember } from '../../../shared/council.interface';
import type { CouncilEvidence } from '../../../server/modules/council/council.rules';
import type { ModelStepRequest, ModelStepResult, ModelStepUsage } from '../../../server/modules/research-core/model-step.interface';
import type { ResearchTask, ResearchTaskAttempt } from '../../../shared/research-workflow.interface';
import type { AgentToolScope, AgentToolDescriptor } from '../../../shared/agent-tooling.interface';

const BASELINE = 'f68e779';
const KEY = 'offline-w2-full-guard-fixture-key';
const queryContext = new AsyncLocalStorage<{ origin: 'loop' | 'heartbeat'; owner?: GuardEvent }>();
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8', cwd: process.cwd() }).trim();
export interface ProductionVersion {
  label: string; commit: string; Council: typeof CouncilToolRuntimeService; Runtime: typeof ResearchRuntimeService;
  modules: Array<{ path: string; sha256: string }>;
}

/** Load real Git objects beside their original modules so every relative dependency still resolves. */
export function loadGuardVersions() {
  const paths = ['server/modules/council/council-tool-runtime.service.ts', 'server/modules/research-runtime/research-runtime.service.ts'];
  const nonce = randomUUID();
  const runtimePath = resolve(`server/modules/research-runtime/.guard-baseline-${nonce}.cjs`);
  const councilPath = resolve(`server/modules/council/.guard-baseline-${nonce}.cjs`);
  const originals = paths.map(path => execFileSync('git', ['show', `${BASELINE}:${path}`], { encoding: 'utf8', cwd: process.cwd() }));
  const continuationPath = 'server/modules/council/council.workflow-executor.ts';
  const historicalContinuation = execFileSync('git', ['show', `${BASELINE}:${continuationPath}`], { encoding: 'utf8' });
  const activeMethod = (source: string) => { const normalized = source.replace(/\r\n/gu, '\n');
    const start = normalized.indexOf('  async active('), end = normalized.indexOf('  async execute(', start);
    assert.ok(start >= 0 && end > start); return normalized.slice(start, end); };
  const activeSource = activeMethod(readFileSync(continuationPath, 'utf8'));
  assert.equal(activeSource, activeMethod(historicalContinuation), 'The production continuation callback must be identical on both sides');

  const oldImport = "'../research-runtime/research-runtime.service'";
  assert.equal(originals[0].split(oldImport).length, 2);
  const compile = (source: string) => transformSync(source, { loader: 'ts', format: 'cjs', target: 'es2022',
    tsconfigRaw: { compilerOptions: { experimentalDecorators: true } } }).code;
  writeFileSync(runtimePath, compile(originals[1]));
  writeFileSync(councilPath, compile(originals[0].replace(oldImport, `'../research-runtime/.guard-baseline-${nonce}.cjs'`)));
  const cleanup = () => { unlinkSync(councilPath); unlinkSync(runtimePath); };
  try {
    // The local compiler erases TypeScript/decorators; only the internal import path is redirected.
    const council: unknown = require(councilPath);
    const runtime: unknown = require(runtimePath);
    assert.ok(council && typeof council === 'object' && 'CouncilToolRuntimeService' in council && typeof council.CouncilToolRuntimeService === 'function');
    assert.ok(runtime && typeof runtime === 'object' && 'ResearchRuntimeService' in runtime && typeof runtime.ResearchRuntimeService === 'function');
    const before: ProductionVersion = { label: 'f68e779', commit: git('rev-parse', BASELINE),
      Council: council.CouncilToolRuntimeService as typeof CouncilToolRuntimeService,
      Runtime: runtime.ResearchRuntimeService as typeof ResearchRuntimeService,
      modules: paths.map((path, index) => ({ path, sha256: sha256(originals[index]) })) };
    const after: ProductionVersion = { label: 'b4', commit: git('rev-parse', 'HEAD'), Council: CouncilToolRuntimeService, Runtime: ResearchRuntimeService,
      modules: paths.map(path => ({ path, sha256: sha256(readFileSync(path, 'utf8')) })) };
    return { before, after, cleanup, loader: { baseline: BASELINE, onlyRewrite: `${oldImport} -> baseline runtime module`,
      continuation: { path: continuationPath, sha256: sha256(activeSource), unchangedFromBaseline: true },
      temporaryPaths: [relative(process.cwd(), councilPath), relative(process.cwd(), runtimePath)] } };
  } catch (error) { cleanup(); throw error; }
}

export async function withFullGuardFixture<T>(run: (fixture: Awaited<ReturnType<typeof buildFixture>>) => Promise<T>, rowCount = 5000): Promise<T> {
  const url = process.env.W2_B4_TEST_DATABASE_URL ?? 'postgres://postgres:test-only@127.0.0.1:55450/squabble_w2_b4_test';
  const target = new URL(url);
  assert.ok(['postgres:', 'postgresql:'].includes(target.protocol) && target.hostname === '127.0.0.1'
    && target.port === '55450' && target.pathname === '/squabble_w2_b4_test', 'Only the Track 4 disposable PG database is allowed');
  const namespace = `w2_full_guard_${randomUUID().replaceAll('-', '')}`;
  const admin = postgres(url, { max: 1, onnotice: () => {} });
  const statements: string[] = [];
  const sqlOwners: Array<GuardEvent | undefined> = [];
  const ownership = new DriverSqlOwnership<GuardEvent>(() => queryContext.getStore()?.owner);
  const nativeClient = postgres(url, { max: 1, onnotice: () => {}, connection: { search_path: namespace },
    debug(connection, query) { statements.push(query); sqlOwners.push(ownership.observe(connection, query)); } });
  const client = ownership.wrap(nativeClient);
  const previousKey = process.env.SETTINGS_ENCRYPTION_KEY;
  process.env.SETTINGS_ENCRYPTION_KEY = KEY;
  await admin.unsafe(`CREATE SCHEMA ${namespace}`);
  try {
    await client.unsafe(readFileSync('scripts/db/01_schema.sql', 'utf8'));
    return await run(await buildFixture(client, statements, sqlOwners, rowCount));
  } finally {
    if (previousKey === undefined) delete process.env.SETTINGS_ENCRYPTION_KEY; else process.env.SETTINGS_ENCRYPTION_KEY = previousKey;
    await client.end(); await admin.unsafe(`DROP SCHEMA ${namespace} CASCADE`); await admin.end();
  }
}

async function buildFixture(client: ReturnType<typeof postgres>, statements: string[], sqlOwners: Array<GuardEvent | undefined>, rowCount: number) {
  const db = drizzle(client), owner = randomUUID(), sourceId = randomUUID(), versionId = randomUUID();
  await client`INSERT INTO users(id,username,password_hash) VALUES(${owner},${owner.slice(0, 20)},'fixture')`;
  await client`INSERT INTO data_library_sources(id,owner,kind,title,format) VALUES(${sourceId},${owner},'page','Guard fixture','text')`;
  await client`INSERT INTO data_library_versions(id,owner,source_id,version,content_hash,raw_content,extracted_text,sections,byte_length,extraction_state)
    VALUES(${versionId},${owner},${sourceId},1,${'a'.repeat(64)},'fixture','fixture','[]',7,'succeeded')`;
  const now = new Date().toISOString();
  const dataset = await new DataDatasetService(db).create(owner, { metadata: {
    sourceVersion: { sourceId, sourceVersionId: versionId, contentHash: 'a'.repeat(64) }, dependencies: [], schema: { value: 'decimal' }, schemaVersion: '1',
    provider: 'offline-fixture', operation: 'full-guard', parameterVersion: '1',
    timing: { observedAt: now, fetchedAt: now, dataAsOf: null, marketDate: null, reportPeriod: null, announcedAt: null,
      availableAt: null, availableAtBasis: null, datePrecision: 'instant' },
    coverage: { status: 'complete', rowCount, expectedRowCount: rowCount, from: null, to: null, missing: [], delayed: false },
    adjustment: 'unknown', corporateActionsVersionId: null, dataClasses: ['private_material'],
    license: { termsRef: null, permittedUses: ['research'], retentionUntil: null },
  }, rows: Array.from({ length: rowCount }, (_, index) => ({ value: String(index), note: 'immutable full guard fixture row' })) });
  const budget = new LlmBudgetService(db);
  await budget.saveSettings(owner, { ...await budget.getSettings(owner), enabled: false });
  const [connection] = await db.insert(modelConnections).values({ owner, name: 'Offline guard fixture', baseUrl: 'https://fixture.invalid/v1',
    fastModel: 'fixture-model', slowModel: 'fixture-model', apiKeyEnc: encryptSecret('synthetic-key-never-sent', KEY) }).returning();
  const settings = new SettingsService(db, undefined, new ModelConnectionsService(db));
  const evidence: CouncilEvidence[] = [{ id: 'fixture-evidence', title: 'Immutable dataset', content: 'Saved dataset metadata',
    role: 'fundamental', sourceName: 'Dataset source', sourceUrl: null, fetchedAt: now, relevanceScore: 1,
    libraryReferences: [{ sourceId, versionId }] }];
  return { db, client, statements, sqlOwners, owner, sourceId, dataset, connection, settings, evidence, budget };
}
export type FullGuardFixture = Awaited<ReturnType<typeof buildFixture>>;
export interface GuardEvent { step: number; stage: string; origin: 'loop' | 'heartbeat'; success: boolean; first?: boolean; sqlStart: number; sqlEnd: number; start: number; end: number }

/** Six real loop steps, five bounded unknown-tool feedback responses and a final saved result; no transport. */
export async function prepareGuardRun(f: FullGuardFixture, version: ProductionVersion, path: 'chat' | 'workflow',
  options: { sharedRow?: typeof councilSessions.$inferSelect; member?: CouncilMember; members?: CouncilMember[]; position?: number; beforeModel?: (call: number) => Promise<void>; receiptUsage?: ModelStepUsage } = {}) {
  let modelCalls = 0;
  class OfflineAdapter extends AiSdkModelAdapter {
    async stream(request: ModelStepRequest): Promise<ModelStepResult> {
      return this.generate(request);
    }
    async generate(_request: ModelStepRequest): Promise<ModelStepResult> {
      if (modelCalls >= 6) throw new Error('LEGACY_REPLAY_MODEL_SEND_FORBIDDEN');
      const final = ++modelCalls === 6;
      await options.beforeModel?.(modelCalls);
      return { text: final ? '{}' : '', toolCalls: final ? [] : [{ id: `feedback-${modelCalls}`, toolId: 'unknown-fixture-tool', arguments: {} }],
        finishReason: final ? 'stop' : 'tool-calls', usage: options.receiptUsage ?? { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, providerRequestId: `offline-${modelCalls}` };
    }
  }
  const model = new ModelStepService(f.settings, new OfflineAdapter());
  if (version.label === BASELINE) {
    // The f68e779 resolver had no packing metadata; do not inject a later contract into historical fixtures.
    const resolveModel = model.resolve.bind(model);
    model.resolve = async (...args) => { const resolved = await resolveModel(...args); Reflect.deleteProperty(resolved, 'prefixPackingVersion'); return resolved; };
  }
  const resolved = await model.resolve(f.owner, f.connection.id, 'fast');
  await f.client`INSERT INTO agent_model_capabilities(owner,connection_id,model,config_hash,run_id,supported,enabled)
    VALUES(${f.owner},${resolved.connectionId},${resolved.model},${resolved.connectionConfigHash},${randomUUID()},true,true)
    ON CONFLICT(owner,connection_id,model,config_hash) DO NOTHING`;
  const journal = new RuntimeJournalService(f.db, KEY), invocations = new RuntimeInvocationsService(f.db, KEY);
  const capabilities = new ModelCapabilityService(f.db, model, journal, new RuntimeDispatchService(f.budget, f.db), invocations);
  const tools = new ResearchToolsService(f.db, undefined, undefined, undefined);
  const createService = (implementation: ProductionVersion) => new implementation.Council(f.db, model, capabilities, journal, new RuntimeDispatchService(f.budget, f.db), invocations,
    tools, new ToolConnectionsService(f.db), new ToolBudgetService(f.db), f.budget, new ToolActionsService(f.db));
  const service = createService(version);
  const member: CouncilMember = options.member ?? { id: 'analyst', name: 'Analyst', role: 'researcher', model: 'fast', connectionId: f.connection.id, instructions: '' };
  const members = options.members ?? [member];
  const checkpoint = options.sharedRow?.checkpoint ?? newCheckpoint(members, { independent: true });
  checkpoint.simple!.commonEvidence = f.evidence;
  if (path === 'workflow') checkpoint.workflow = { goal: 'comprehensive', peers: [], parallelism: 1, recallEnabled: false, toolMode: 'auto' };
  const config = normalizeBuilderConfig({ name: 'Full guard fixture', template: 'guard', tickers: ['AAPL'],
    minimumRating: 'Buy', customPrompt: '', maxOrderPct: 5, dailyLossLimitPct: 3, maxOrdersPerDay: 1, notifyOnProposal: false,
    council: { enabled: true, webResearch: false, members } });
  const row = options.sharedRow ?? (await f.db.insert(councilSessions).values({ owner: f.owner, ticker: 'AAPL', language: 'en', profileVersion: 1,
    profileSnapshot: config, checkpoint, evidenceSnapshot: f.evidence, status: 'running' }).returning())[0];
  const attempt: ResearchTaskAttempt = { id: randomUUID(), messageId: randomUUID(), revision: 1, kind: 'work', startedAt: new Date().toISOString(), state: 'running' };
  const task: ResearchTask = { id: randomUUID(), key: options.position ? 'business' : 'financials', sessionId: row.id, cycleId: checkpoint.cycleId, revision: 1,
    position: options.position ?? 0, memberId: member.id, dependencies: [], state: 'running', reason: null, attempts: [attempt], delivery: null,
    skills: [], reworks: 0, acceptedAttemptId: null, updatedAt: new Date().toISOString() };
  if (path === 'workflow') await f.db.insert(councilResearchTasks).values({ ...task, owner: f.owner, updatedAt: new Date() });
  const eligible = path === 'chat' ? await service.eligible(f.owner, row, member) : await service.eligibleWorkflowTask(f.owner, row, member, task, attempt);
  assert.equal(eligible, true);
  let continuationCalls = 0;
  const continuation = new CouncilWorkflowExecutor({ db: f.db, llm: undefined, store: undefined, activity: async () => {} });
  const shouldContinue = async () => { continuationCalls++; return continuation.active(row); };
  let validationCallbacks = 0;
  const input = { owner: f.owner, row, member, prompt: [{ role: 'system' as const, content: 'Return contribution JSON.' }], context: {},
    evidence: f.evidence, shouldContinue, activity: async () => {}, validate: async () => { validationCallbacks++; } };
  return { row, task, attempt, journal, model, invocations, continuation, validationCallbacks: () => validationCallbacks, modelCalls: () => modelCalls, continuationCalls: () => continuationCalls,
    invoke: () => path === 'chat' ? service.execute(input) : service.executeWorkflowTask({ ...input, task, attempt, tasks: [task] }),
    replay: (implementation: ProductionVersion) => path === 'chat' ? createService(implementation).execute(input)
      : createService(implementation).executeWorkflowTask({ ...input, task, attempt, tasks: [task] }),
  };
}

export async function traceGuardRun(f: FullGuardFixture, version: ProductionVersion, path: 'chat' | 'workflow') {
  const prepared = await prepareGuardRun(f, version, path);
  const original = Object.getOwnPropertyDescriptor(version.Runtime.prototype, 'guard');
  assert.ok(original && typeof original.value === 'function');
  const originalGuard: (...args: unknown[]) => unknown = original.value;
  const events: GuardEvent[] = [];
  const pending: Promise<void>[] = [];
  const registerPending = () => { let done = () => {}; pending.push(new Promise<void>(resolve => { done = resolve; })); return done; };
  let step = -1;
  const beginStep = prepared.journal.beginStep.bind(prepared.journal);
  prepared.journal.beginStep = async (...args: Parameters<RuntimeJournalService['beginStep']>) => {
    step = args[3].index;
    const firstGate = [...events].reverse().find(event => event.origin === 'loop' && event.stage === 'model');
    assert.ok(firstGate && firstGate.stage === 'model', 'A real model guard must precede beginStep');
    firstGate.step = step; firstGate.first = true;
    return beginStep(...args);
  };
  const realInterval = global.setInterval;
  const realHeartbeat = prepared.journal.heartbeat.bind(prepared.journal);
  const realRead = prepared.journal.read.bind(prepared.journal);
  const realActive = prepared.continuation.active.bind(prepared.continuation);
  const observeCancellation = async <T>(stage: string, operation: () => Promise<T>): Promise<T> => {
    const context = queryContext.getStore();
    if (context?.origin !== 'heartbeat' || context.owner) return operation();
    const done = registerPending();
    const event: GuardEvent = { step, stage, origin: 'heartbeat', success: false, sqlStart: f.statements.length,
      sqlEnd: 0, start: performance.now(), end: 0 };
    try {
      const result = await queryContext.run({ origin: 'heartbeat', owner: event }, operation);
      event.success = result !== false;
      return result;
    } finally { event.end = performance.now(); event.sqlEnd = f.statements.length; events.push(event); done(); }
  };
  // B3's independent cancellation poll runs outside guard(); count its real journal/continuation work too.
  prepared.journal.read = (...args) => observeCancellation('cancellation-journal', () => realRead(...args));
  prepared.continuation.active = (...args) => observeCancellation('cancellation-continuation', () => realActive(...args));
  const measuredInterval = (callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => realInterval(
    () => queryContext.run({ origin: 'heartbeat' }, () => callback(...args)), delay);
  // Preserve the production 20s timer and callback. Label its work; never disable or shorten it.
  Object.assign(measuredInterval, realInterval);
  Reflect.set(global, 'setInterval', measuredInterval);
  prepared.journal.heartbeat = async (...args: Parameters<RuntimeJournalService['heartbeat']>) => {
    const done = registerPending();
    const event: GuardEvent = { step, stage: 'heartbeat-journal', origin: 'heartbeat', success: false, sqlStart: f.statements.length, sqlEnd: 0, start: performance.now(), end: 0 };
    try { await queryContext.run({ origin: 'heartbeat', owner: event }, () => realHeartbeat(...args)); event.success = true; }
    finally { event.end = performance.now(); event.sqlEnd = f.statements.length; events.push(event); done(); }
  };
  Object.defineProperty(version.Runtime.prototype, 'guard', { ...original, value: async function(
    scope: AgentToolScope, stage: string, descriptor?: AgentToolDescriptor,
  ) {
    const done = registerPending();
    const event: GuardEvent = { step, stage, origin: queryContext.getStore()?.origin ?? 'loop', success: false, sqlStart: f.statements.length, sqlEnd: 0, start: performance.now(), end: 0 };
    try {
      const result = await queryContext.run({ origin: event.origin, owner: event }, () => originalGuard.call(this, scope, stage, descriptor));
      event.success = result === true;
      return result;
    } finally { event.end = performance.now(); event.sqlEnd = f.statements.length; events.push(event); done(); }
  } });
  f.statements.length = 0; f.sqlOwners.length = 0;
  try {
    const result = await prepared.invoke();
    for (;;) { const count = pending.length; await Promise.all(pending); await Promise.resolve(); if (pending.length === count) break; }
    assert.equal(prepared.modelCalls(), 6);
    assert.equal((await prepared.journal.read(f.owner, result.runId)).state, 'accepted');
    const normal = [1, 2, 3, 4].map(index => {
      const first = events.find(event => event.first && event.step === index);
      const next = events.find(event => event.first && event.step === index + 1);
      assert.ok(first && next);
      const guards = events.filter(event => event.end > first.start && event.start < next.start);
      assert.ok(guards.every(event => event.success), 'Rejected guard/heartbeat cannot be a normal-step sample');
      const owned = guards.filter(event => event.stage === 'model' && event.start >= first.start);
      assert.ok(owned.length > 0 && owned.every(event => event.stage === 'model'));
      const sqlIndices = new Set<number>();
      for (const event of guards) for (let query = Math.max(first.sqlStart, event.sqlStart); query < Math.min(next.sqlStart, event.sqlEnd); query++) { if (f.sqlOwners[query] === event) sqlIndices.add(query); }
      const intervals = guards.map(event => [Math.max(first.start, event.start), Math.min(next.start, event.end)])
        .sort((a, b) => a[0] - b[0]);
      let guardMs = 0, end = first.start;
      for (const interval of intervals) { if (interval[1] > end) { guardMs += interval[1] - Math.max(end, interval[0]); end = interval[1]; } }
      const isolated = owned.filter(event => event.origin === 'loop' && !events.some(other => other !== event && other.start < event.end && other.end > event.start));
      for (const event of isolated) assert.equal(f.sqlOwners.slice(event.sqlStart, event.sqlEnd).filter(owner => owner === event).length, event.sqlEnd - event.sqlStart, 'Driver SQL ownership must cover every isolated guard statement');
      return { index, guardCalls: owned.length, heartbeatJournalCalls: guards.filter(event => event.stage === 'heartbeat-journal').length,
        cancellationPollReads: guards.filter(event => event.stage === 'cancellation-journal').length,
        cancellationContinuations: guards.filter(event => event.stage === 'cancellation-continuation').length,
        guardSql: sqlIndices.size, guardMs,
        loopStepSql: next.sqlStart - first.sqlStart, loopStepMs: next.start - first.start,
        guardInvocations: isolated.map(event => ({ sql: event.sqlEnd - event.sqlStart, ms: event.end - event.start })),
        overlappingGuards: owned.length - isolated.length,
      };
    });
    return { path, modelCalls: prepared.modelCalls(), continuationCalls: prepared.continuationCalls(), failures: 0,
      normalSteps: normal, allGuards: events.map(event => ({ step: event.step, stage: event.stage, origin: event.origin, success: event.success, sql: event.sqlEnd - event.sqlStart, ms: event.end - event.start })),
      guardQueryShapes: [...new Set(events.flatMap(event => f.statements.slice(event.sqlStart, event.sqlEnd)
        .filter((_query, index) => f.sqlOwners[event.sqlStart + index] === event)))],
      frozenDatasetRows: f.dataset.coverage.rowCount };
  } finally { Object.defineProperty(version.Runtime.prototype, 'guard', original); prepared.journal.beginStep = beginStep;
    prepared.journal.heartbeat = realHeartbeat; prepared.journal.read = realRead; prepared.continuation.active = realActive; Reflect.set(global, 'setInterval', realInterval); }
}

/** Real f68e779-produced encrypted requests and hashes are replayed by the b4 Council/runtime paths. */
export async function runLegacyReplayCheck(receiptUsage?: ModelStepUsage) {
  const versions = loadGuardVersions();
  try {
    return await withFullGuardFixture(async f => {
      const proofs = [];
      for (const path of ['chat', 'workflow'] as const) {
        const prepared = await prepareGuardRun(f, versions.before, path, { receiptUsage });
        const original = await prepared.invoke();
        const saved = await prepared.journal.read(f.owner, original.runId);
        assert.equal(saved.state, 'accepted');
        assert.ok(!Object.hasOwn(saved.policy, 'authoritySnapshot') && !Object.hasOwn(saved.policy, 'authoritySelection'));
        const initial = saved.initialRequest;
        assert.ok(initial && typeof initial === 'object' && !Object.hasOwn(initial, 'promptVersion') && !Object.hasOwn(initial, 'promptVersions'));
        assert.equal(saved.initialRequestHash, canonicalHash(initial));
        const oldSteps = saved.steps.map(step => {
          const request: unknown = JSON.parse(decryptSecret(step.requestEnc, KEY));
          assert.ok(request && typeof request === 'object' && !Object.hasOwn(request, 'promptVersion') && !Object.hasOwn(request, 'promptVersions'));
          assert.equal(step.requestHash, canonicalHash(request));
          return { id: step.id, requestHash: step.requestHash, requestEnc: step.requestEnc };
        });
        assert.equal(oldSteps.length, 6);
        await f.client`UPDATE agent_runtime_runs SET state='failed' WHERE id=${saved.id}`;
        await f.client`UPDATE agent_runtime_steps SET state='parse_failed' WHERE id=${saved.steps.at(-1)!.id}`;
        const reservation = saved.steps.find(step => step.budgetId)?.budgetId;
        assert.ok(reservation);
        await f.client`UPDATE llm_budget_usage SET status='reserved',charged_tokens=0,settled_at=NULL,input_rate=2,cached_input_rate=0.5,output_rate=4 WHERE id=${reservation}`;
        // Intervening revoke/re-enable must never be treated as continuous authorization.
        await f.client`UPDATE data_library_sources SET enabled=false,revision=revision+1 WHERE id=${f.sourceId}`;
        await f.client`UPDATE data_library_sources SET enabled=true,revision=revision+1 WHERE id=${f.sourceId}`;
        const callsBefore = prepared.modelCalls(), validationsBefore = prepared.validationCallbacks();
        f.statements.length = 0;
        const reauthorizationRequired = (error: unknown) => {
          if (!(error instanceof ConflictException)) return false;
          const body = error.getResponse();
          return typeof body === 'object' && 'code' in body && body.code === 'RUNTIME_LEGACY_AUTHORITY_REAUTH_REQUIRED';
        };
        await assert.rejects(prepared.replay(versions.after), reauthorizationRequired);
        const [reconciled] = await f.client`SELECT status,charged_tokens,cached_input_tokens,reasoning_tokens,cost_usd FROM llm_budget_usage WHERE id=${reservation}`;
        assert.equal(reconciled.status, 'completed');
        const usage = receiptUsage ?? { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
        assert.equal(reconciled.charged_tokens, usage.totalTokens);
        assert.equal(reconciled.cached_input_tokens, usage.cachedInputTokens ?? 0);
        assert.equal(reconciled.reasoning_tokens, usage.reasoningTokens ?? 0);
        if (usage.cacheCreationInputTokens) assert.equal(reconciled.cost_usd, null, 'Cache-write rate is unknown');
        else assert.equal(Number(reconciled.cost_usd), ((usage.inputTokens! - (usage.cachedInputTokens ?? 0)) * 2 + (usage.cachedInputTokens ?? 0) * 0.5 + usage.outputTokens! * 4) / 1e6);
        assert.equal(prepared.validationCallbacks(), validationsBefore, 'No domain publication callback may run');
        assert.equal(prepared.modelCalls(), callsBefore);
        // Offline-only replay consumes old responses. All new transport/approval ports fail closed.
        const request: unknown = initial;
        assert.ok(request && typeof request === 'object' && 'messages' in request && Array.isArray(request.messages) && 'catalog' in request);
        const offline = new versions.after.Runtime(prepared.journal, prepared.model, prepared.invocations, {
          shouldContinue: async () => true, assertScope: async () => {},
          dispatch: { reserve: async () => { throw new Error('OFFLINE_NEW_DISPATCH_FORBIDDEN'); },
            settle: (owner, id, usage, failed) => new RuntimeDispatchService(f.budget, f.db).settle(owner, id, usage, failed) },
          tools: { invoke: async () => { throw new Error('OFFLINE_NEW_TOOL_FORBIDDEN'); } },
          approvals: { park: async () => { throw new Error('OFFLINE_NEW_APPROVAL_FORBIDDEN'); } },
        });
        const replay = await offline.execute({ owner: f.owner, runId: saved.id, modelRequest: request as ModelStepRequest,
          scope: { owner: f.owner, runId: saved.id, sessionId: prepared.row.id, revision: prepared.row.revision,
            leaseToken: '', allowedInstrumentIds: [], allowedAccountIds: [], allowedDataClasses: ['private_material'],
            sourceVersions: [], permissionRevision: prepared.row.revision },
          validateFinal: async text => { assert.equal(text, '{}'); },
        });
        assert.equal(replay.status, 'accepted');
        const current = await prepared.journal.read(f.owner, saved.id);
        assert.equal(prepared.modelCalls(), callsBefore);
        assert.equal(current.initialRequestHash, saved.initialRequestHash);
        assert.equal(current.initialRequestEnc, saved.initialRequestEnc);
        assert.deepEqual(current.steps.map(step => ({ id: step.id, requestHash: step.requestHash, requestEnc: step.requestEnc })), oldSteps);
        assert.ok(!Object.hasOwn(current.policy, 'authoritySelection') && !Object.hasOwn(current.policy, 'authoritySnapshot'));
        assert.ok(f.statements.every(query => !query.includes('WITH versions AS')), 'Legacy runs must never be re-stamped');
        await assert.rejects(prepared.replay(versions.after), reauthorizationRequired);
        assert.equal(prepared.validationCallbacks(), validationsBefore);
        assert.equal(prepared.modelCalls(), callsBefore);
        proofs.push({ path, historicalSteps: oldSteps.length, historicalPromptStampsAbsent: true,
          encryptedRequestsUnchanged: true, requestHashesUnchanged: true, initialRequestUnchanged: true,
          modelDispatchesDuringReplay: 0, offlineReservationSettled: true, offlineReplayAccepted: true,
          snapshotSqlDuringLegacyReplay: 0, revokedLegacySourceDenied: true, reenabledLegacySourceDenied: true, publicationCallbacksDuringReplay: 0 });
      }
      return { baselineCommit: versions.before.commit, consumerCommit: versions.after.commit, proofs };
    }, 50);
  } finally { versions.cleanup(); }
}

function summarize(samples: Array<{ sql: number; ms: number }>) {
  const sorted = samples.map(sample => sample.ms).sort((a, b) => a - b);
  const quantile = (p: number) => { if (!sorted.length) return null; const position = (sorted.length - 1) * p, lower = Math.floor(position), fraction = position - lower;
    return sorted[lower] + (sorted[Math.ceil(position)] - sorted[lower]) * fraction; };
  return { samples: samples.length, totalSql: samples.reduce((sum, sample) => sum + sample.sql, 0),
    sqlPerSample: samples.length ? samples.reduce((sum, sample) => sum + sample.sql, 0) / samples.length : null,
    totalWallMs: samples.reduce((sum, sample) => sum + sample.ms, 0), p50Ms: quantile(0.5), p95Ms: quantile(0.95),
    minMs: sorted[0] ?? null, maxMs: sorted.at(-1) ?? null, raw: samples };
}

/** Read effective settings from the same connection used by both production versions. */
export async function readGuardDurabilitySettings(client: ReturnType<typeof postgres>) {
  const [settings] = await client`SELECT current_setting('fsync') AS fsync,
    current_setting('synchronous_commit') AS synchronous_commit,
    current_setting('max_locks_per_transaction') AS max_locks_per_transaction`;
  return { fsync: String(settings.fsync), synchronous_commit: String(settings.synchronous_commit),
    max_locks_per_transaction: String(settings.max_locks_per_transaction) };
}

export async function runFullGuardBenchmark(rounds = 5, rowCount = 5000) {
  assert.ok(Number.isInteger(rounds) && rounds >= 5 && rounds <= 20);
  assert.ok(Number.isInteger(rowCount) && rowCount > 0 && rowCount <= 100000);
  const versions = loadGuardVersions();
  try {
    return await withFullGuardFixture(async f => {
      const postgresSettings = await readGuardDurabilitySettings(f.client);
      const warmup = [];
      for (const path of ['chat', 'workflow'] as const) for (const version of [versions.before, versions.after]) {
        const result = await traceGuardRun(f, version, path);
        warmup.push({ path, version: version.label, accepted: result.failures === 0 });
      }
      const runs = [];
      for (let round = 0; round < rounds; round++) for (const path of ['chat', 'workflow'] as const) {
        for (const version of round % 2 ? [versions.after, versions.before] : [versions.before, versions.after]) {
          runs.push({ round, version: version.label, ...await traceGuardRun(f, version, path) });
        }
      }
      const summary = (['chat', 'workflow'] as const).map(path => ({ path,
        versions: [versions.before, versions.after].map(version => {
          const selected = runs.filter(run => run.path === path && run.version === version.label);
          const normal = selected.flatMap(run => run.normalSteps);
          return { version: version.label, normalGuardInvocation: summarize(normal.flatMap(step => step.guardInvocations)),
            normalModelStepGuards: summarize(normal.map(step => ({ sql: step.guardSql, ms: step.guardMs }))),
            offlineLoopStep: summarize(normal.map(step => ({ sql: step.loopStepSql, ms: step.loopStepMs }))),
            observedGuardCallsPerStep: [...new Set(normal.map(step => step.guardCalls))],
            observedCancellationPollReadsPerStep: [...new Set(normal.map(step => step.cancellationPollReads))],
            observedCancellationContinuationsPerStep: [...new Set(normal.map(step => step.cancellationContinuations))],
            roundGuardP95Ms: selected.map(run => summarize(run.normalSteps.map(step => ({ sql: step.guardSql, ms: step.guardMs }))).p95Ms),
          };
        }) }));
      assert.deepEqual(await readGuardDurabilitySettings(f.client), postgresSettings, 'A/B durability settings must remain identical throughout the run');
      return { unitDefinitions: {
        normalGuardInvocation: 'One actual non-overlapping foreground ResearchRuntimeService.guard(scope, model) call, including journal.read, actual shouldContinue callbacks and Council assertScope/verify; overlapping calls remain in per-step unions/allGuards.',
        normalModelStepGuards: 'Union of actual guard/heartbeat-journal and independent cancellation journal/continuation intervals and SQL indices for an intermediate model step; overlapping SQL counted once, no guessed multiplier. Steps 1-4 of each actual six-step controlled loop.',
        offlineLoopStep: 'From the first guard entry of a model step to the next step first guard entry; includes journal dispatch/receipts/budget and the synchronous fake provider result, excludes setup and final acceptance.',
      }, baseline: { commit: versions.before.commit, modules: versions.before.modules },
      after: { commit: versions.after.commit, modules: versions.after.modules },
      baselineLoader: { historicalResolverCompatibility: 'Remove only the post-f68e779 prefixPackingVersion metadata from the shared resolver output for historical runs; settings/decryption and SQL execute unchanged.', onlyRewrite: versions.loader.onlyRewrite, continuation: versions.loader.continuation, compiler: 'esbuild TypeScript-to-CJS, experimentalDecorators=true; source functions unchanged', cleanup: 'Both temporary source modules are removed in finally.' },
      harness: ['scripts/fixtures/w2-track4/full-guard-benchmark.ts', 'scripts/fixtures/w2-track4/driver-sql-ownership.ts']
        .map(path => ({ path, sha256: sha256(readFileSync(path, 'utf8')) })),
      environment: { postgresSettings, durabilityScope: 'Both A/B versions use the same connection and unchanged effective settings. Real SQL and complete transactions are retained. This benchmark does not test power-loss durability.', postgresVersion: String((await f.client`SHOW server_version`)[0].server_version), nodeVersion: process.version,
        logicalCpus: require('node:os').availableParallelism(), poolMax: 1, concurrency: 1, datasetRows: rowCount,
        configuration: 'Same owner, model connection, capability and immutable dataset; independent fresh sessions/runs; no team or roster binding.' },
      methodology: { rounds, order: 'Alternating A/B then B/A each round; one warmup loop per path/version excluded.',
        quantile: 'Linear interpolation at (n-1)*p, matching percentile_cont; SQL counted with postgres-js debug, including BEGIN/COMMIT.',
        overlap: 'AsyncLocalStorage labels query enqueue, with transaction tokens and connection IDs preserving ownership through postgres-js pool/socket callbacks; interval and SQL-index unions avoid double-counting and exclude concurrent non-Guard work; the original 20s heartbeat and independent cancellation timer remain enabled; actual background journal reads and continuation checks are measured separately and included in per-step unions.',
        firstAndFinalGuards: 'Retained in allGuards, excluded from warmed intermediate summaries; full checks still execute.',
        fixtureContinuation: 'Production CouncilWorkflowExecutor.active(row), whose non-team revision/status branch is unchanged from f68e779; invoked whenever production calls shouldContinue.',
        paidCalls: 0, externalNetworkCalls: 0, note: 'Local timing is noisy; no production TTFT or deployment claim.' }, warmup, summary, runs };
    }, rowCount);
  } finally { versions.cleanup(); }
}

if (require.main === module) {
  runFullGuardBenchmark().then(result => {
    if (process.argv[2]) writeFileSync(process.argv[2], JSON.stringify(result, null, 2) + '\n');
    process.stdout.write(JSON.stringify({ summary: result.summary.map(row => ({ path: row.path, versions: row.versions.map(version => ({
      version: version.version, guardsPerStep: version.observedGuardCallsPerStep,
      invocationSql: version.normalGuardInvocation.sqlPerSample, invocationP95Ms: version.normalGuardInvocation.p95Ms,
      stepGuardSql: version.normalModelStepGuards.sqlPerSample, stepGuardP95Ms: version.normalModelStepGuards.p95Ms,
      offlineStepSql: version.offlineLoopStep.sqlPerSample, offlineStepP95Ms: version.offlineLoopStep.p95Ms,
    })) })), environment: result.environment }, null, 2) + '\n');
  }).catch(error => { process.stderr.write(String(error.stack ?? error) + '\n'); process.exitCode = 1; });
}

import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { and, eq } from 'drizzle-orm';
import { CouncilToolRuntimeService } from './council-tool-runtime.service';
import { CouncilWorkflow, type WorkflowCallbacks } from './council.workflow';
import { CouncilWorkflowStore } from './council.workflow-store';
import { teamTaskPlan } from './council.team';
import type { CouncilEvidence } from './council.rules';
import { RuntimeJournalService } from '../research-runtime/runtime-journal.service';
import { RuntimeDispatchService } from '../research-runtime/runtime-dispatch.service';
import { RuntimeInvocationsService } from '../research-runtime/runtime-invocations.service';
import { LlmBudgetService } from '../llm-budget/llm-budget.service';
import { ToolBudgetService } from '../tool-connections/tool-budget.service';
import { ToolActionsService } from '../tool-actions/tool-actions.service';
import { ModelStepService } from '../research-core/model-step.service';
import { AiSdkModelAdapter } from '../research-core/ai-sdk-model.adapter';
import { ResearchToolsService } from '../research-tools/research-tools.service';
import { DataLibraryService } from '../data-library/data-library.service';
import { councilSessions } from '../../database/council.schema';
import { councilResearchTasks } from '../../database/research-workflow.schema';
import { agentRuntimeRuns, agentToolInvocations } from '../../database/agent-tooling.schema';
import { normalizeBuilderConfig } from '../paper-trading/agent-builder.rules';
import { newCheckpoint } from './council.dialogue';
import { makeSourceScopeFixture } from '../teams/team-source-scope.fixture';
import type { CouncilMember } from '../../../shared/council.interface';
import type { ResearchSkillPin, ResearchTaskKind } from '../../../shared/research-workflow.interface';

const databaseUrl = process.env.COUNCIL_TEST_DATABASE_URL ?? process.env.RESEARCH_TEST_DATABASE_URL;

const SKILL_PIN: ResearchSkillPin = {
  id: 'financial-quality',
  version: '1.0.0',
  hash: 'a'.repeat(64),
  context: 'Verify figures against primary evidence.',
};

function parseFrozenWorkflowContext(messages: Array<{ role: string; content: unknown }>): {
  task?: { key: ResearchTaskKind; id: string };
  skills?: Array<{ id: string; version: string; hash: string }>;
  evidence?: Array<{ id: string }>;
} {
  for (const msg of messages) {
    if (msg.role === 'system' && typeof msg.content === 'string' && msg.content.startsWith('Frozen owner input')) {
      const idx = msg.content.indexOf('\n');
      const parsed = JSON.parse(msg.content.slice(idx + 1)) as { context?: Record<string, unknown> };
      return (parsed.context ?? {}) as {
        task?: { key: ResearchTaskKind; id: string };
        skills?: Array<{ id: string; version: string; hash: string }>;
        evidence?: Array<{ id: string }>;
      };
    }
  }
  return {};
}

test('workflow DAG API nodes execute bounded durable tool loops, self-repair once, and fall back when toolMode is prefetch', { skip: !databaseUrl }, async () => {
  assert.ok(databaseUrl && new URL(databaseUrl).pathname.includes('test'), 'Temporary test database required');
  const namespace = `wf_tool_loop_${randomUUID().replaceAll('-', '')}`;
  const admin = postgres(databaseUrl, { max: 1, onnotice: () => {} });
  const client = postgres(databaseUrl, { max: 8, onnotice: () => {}, connection: { search_path: namespace } });
  await admin.unsafe(`CREATE SCHEMA ${namespace}`);
  try {
    for (const file of [
      '01_schema.sql', '03_agent_builder.sql', '07_llm_budget.sql', '08_investment_council.sql',
      '11_research_tools.sql', '12_council_dialogue.sql', '13_budget_toggle.sql', '14_a2a_agents.sql',
      '15_native_agents.sql', '17_research_memory.sql', '18_research_workflow.sql', '19_atomic_research_theses.sql',
      '20_research_memory_temporal.sql', '21_research_archive_jobs.sql', '27_research_threads.sql',
      '50_data_library.sql', '51_browser_sources.sql', '53_agent_tool_runtime.sql', '54_research_artifacts.sql',
      '55_tool_actions.sql', '56_tool_connections.sql', '59_capability_activation.sql', '61_teams.sql', '62_agent_roster.sql',
    ]) {
      await client.unsafe(readFileSync(`scripts/db/${file}`, 'utf8'));
    }
    const db = drizzle(client);
    const owner = randomUUID();
    await client`INSERT INTO users (id, username, password_hash) VALUES (${owner}, ${owner.slice(0, 20)}, 'fixture')`;

    const library = new DataLibraryService(db);
    const filing = await library.create(owner, {
      kind: 'page',
      title: 'Q4 Footnotes',
      text: 'Operating lease cash outflow was USD 420 million; free cash flow conversion reached 91%.',
    });

    const members: CouncilMember[] = [
      { id: 'researcher', name: 'Analyst', role: 'researcher', model: 'fast', instructions: '', researchFocus: ['financials'] },
      { id: 'challenger', name: 'Skeptic', role: 'challenger', model: 'fast', instructions: '' },
      { id: 'manager', name: 'Lead', role: 'manager', model: 'slow', instructions: '' },
    ];
    const config = normalizeBuilderConfig({
      name: 'DAG Tool Loop Fixture', template: 'guard', tickers: ['AAPL'], minimumRating: 'Buy',
      customPrompt: '', maxOrderPct: 5, dailyLossLimitPct: 3, maxOrdersPerDay: 1, notifyOnProposal: false,
      council: { enabled: true, webResearch: false, members },
    });

    const budget = new LlmBudgetService(db);
    await budget.saveSettings(owner, { ...await budget.getSettings(owner), enabled: false });

    let runtimeModelCalls = 0;
    let legacyReviewCalls = 0;
    let injectedRepairOnce = false;

    const modelStep = new ModelStepService(
      {
        getLlmConfig: async () => ({
          source: 'user', apiKey: 'fake-key', baseUrl: 'https://fixture.example/v1', fastModel: 'gpt-4o-mini', slowModel: 'gpt-4o',
        }),
      },
      new AiSdkModelAdapter(async (_url, init) => {
        runtimeModelCalls += 1;
        const body = JSON.parse(String(init?.body)) as {
          messages: Array<{ role: string; content: unknown }>;
          tools?: Array<{ function: { name: string } }>;
        };
        const ctx = parseFrozenWorkflowContext(body.messages);
        const taskKey = ctx.task?.key ?? 'financials';
        const skills = ctx.skills ?? [SKILL_PIN];
        const baseIds = (ctx.evidence ?? []).map(item => item.id);
        const toolMsgs = body.messages.filter(m => m.role === 'tool');

        let assistantMessage: Record<string, unknown>;
        if (taskKey === 'financials' && toolMsgs.length === 0) {
          const searchTool = (body.tools ?? []).find(t => t.function.name.endsWith('_search_data_library'));
          assert.ok(searchTool, 'financials DAG node must receive search_data_library in its bounded catalog');
          assistantMessage = {
            role: 'assistant',
            content: null,
            tool_calls: [{
              id: `lib-search-${runtimeModelCalls}`,
              type: 'function',
              function: { name: searchTool.function.name, arguments: JSON.stringify({ query: 'Operating lease cash outflow' }) },
            }],
          };
        } else {
          let citedIds = [...baseIds];
          for (const tm of toolMsgs) {
            const raw = typeof tm.content === 'string' ? tm.content : JSON.stringify(tm.content);
            const match = raw.match(/"evidenceId":"([^"]+)"/u);
            if (match?.[1]) citedIds = [match[1], ...citedIds];
          }
          // Exercise 1-A self-repair inside a DAG node once: omit skillVersions on first final attempt.
          const omitSkills = taskKey === 'financials' && !injectedRepairOnce;
          if (omitSkills) injectedRepairOnce = true;
          const payload = {
            conclusion: `${taskKey} verified lease cash outflow from library (${filing.id}).`,
            evidenceIds: citedIds.slice(0, 2),
            asOf: '2026-11-15T00:00:00.000Z',
            currency: 'USD',
            units: 'USD million',
            assumptions: ['Constant FX'],
            gaps: [],
            skillVersions: omitSkills ? [] : skills.map(({ id, version, hash }) => ({ id, version, hash })),
            response: {
              thesis: `${taskKey} thesis`,
              evidencePoints: ['Operating lease outflow USD 420m'],
              risks: ['Rate sensitivity'],
              nextChecks: ['Q1 filing'],
            },
            ...(taskKey === 'summary' ? {
              researchStance: 'balanced',
              thesisCandidates: [{
                claim: 'Cash conversion remains above 90%',
                supportingEvidence: [{ evidenceId: citedIds[0] }],
                opposingEvidence: ['Macro slowdown'],
                assumptions: [],
                indicators: ['FCF conversion'],
                invalidationConditions: ['Conversion drops below 80%'],
                boundaryOrigin: 'proposed',
                evidenceRelations: [{ evidenceId: citedIds[0], role: 'support' }],
              }],
            } : {}),
          };
          assistantMessage = { role: 'assistant', content: JSON.stringify(payload) };
        }
        return Response.json({
          id: `wf-step-${runtimeModelCalls}`,
          model: 'fake-fast',
          created: 1,
          choices: [{ index: 0, finish_reason: assistantMessage.tool_calls ? 'tool_calls' : 'stop', message: assistantMessage }],
          usage: { prompt_tokens: 40, completion_tokens: 20, total_tokens: 60 },
        });
      }),
    );

    const tools = new ResearchToolsService(
      db,
      { getQuote: async () => ({ symbol: 'AAPL', price: 185, currency: 'USD', market: 'US', change: 1, changePercent: 0.5, timestamp: '2026-11-15T00:00:00Z' }) } as never,
      { collectFinancialEvidence: async () => ({ id: 'fin-ev-1', title: 'AAPL Financials', content: 'Revenue 391B', role: 'fundamental', sourceName: 'Fixture', sourceUrl: null, fetchedAt: '2026-11-15T00:00:00Z', relevanceScore: 1 }) } as never,
      { getPreferences: async () => ({ autoArchive: false, recallEnabled: false }) } as never,
      library,
    );

    const journal = new RuntimeJournalService(db, 'fixture-encryption-key-2026');
    const toolRuntime = new CouncilToolRuntimeService(
      db, modelStep, { enabled: async () => true } as never, journal,
      new RuntimeDispatchService(budget, db), new RuntimeInvocationsService(db, 'fixture-encryption-key-2026'),
      tools, { freezeCatalog: async () => ({ descriptors: [], connectionRevisions: {} }) } as never,
      new ToolBudgetService(db), budget, new ToolActionsService(db),
    );

    const legacyLlm = {
      getInputLimit: async () => 16_000,
      chatFastJSON: async (messages: Array<{ content: string }>, _owner: string, opts?: { onDispatch?: () => Promise<void> }) => {
        legacyReviewCalls += 1;
        await opts?.onDispatch?.();
        const input = JSON.parse(messages[1].content) as {
          submitted?: unknown;
          task: { key: string };
          skills: Array<{ id: string; version: string; hash: string }>;
          evidence: Array<{ id: string }>;
        };
        if (input.submitted) {
          return { data: { accepted: true, feedback: 'Verified citations and units.' }, tokens: 15, tokensKnown: true };
        }
        return {
          data: {
            conclusion: `prefetch ${input.task.key}`,
            evidenceIds: input.evidence.slice(0, 1).map(e => e.id),
            asOf: '2026-11-15T00:00:00.000Z',
            currency: 'USD',
            units: 'USD million',
            assumptions: [],
            gaps: ['No dynamic library search in prefetch mode'],
            skillVersions: input.skills.map(({ id, version, hash }) => ({ id, version, hash })),
            response: { thesis: 'Prefetch', evidencePoints: ['Seed fact'], risks: ['Gap'], nextChecks: ['Next'] },
          },
          tokens: 25,
          tokensKnown: true,
        };
      },
      chatSlowJSON: async (messages: Array<{ content: string }>, ownerArg: string, opts?: { onDispatch?: () => Promise<void> }) =>
        legacyLlm.chatFastJSON(messages, ownerArg, opts),
    };

    const seedEvidence: CouncilEvidence[] = [{
      id: 'seed-ev-1', title: 'Initial Snapshot', content: 'AAPL baseline snapshot',
      role: 'fundamental', sourceName: 'Seed', sourceUrl: null, fetchedAt: '2026-11-15T00:00:00.000Z', relevanceScore: 1,
    }];

    let publishedCount = 0;
    const callbacks: WorkflowCallbacks = {
      get: async (who, id) => {
        const [found] = await db.select().from(councilSessions).where(and(eq(councilSessions.owner, who), eq(councilSessions.id, id)));
        return found;
      },
      members: row => row.profileSnapshot.council!.members,
      snapshot: async () => ({ evidence: seedEvidence, sourceRunId: null }),
      pin: () => [SKILL_PIN],
      publish: async (row) => {
        publishedCount += 1;
        await db.update(councilSessions).set({ status: 'completed' }).where(eq(councilSessions.id, row.id));
        return true;
      },
    };

    const workflow = new CouncilWorkflow(db, {
      llm: legacyLlm as never,
      tools,
      toolRuntime,
      activity: async () => undefined,
    }, callbacks);

    // 1) toolMode: 'auto' (default) -> work nodes execute durable multi-step tool loop
    const autoCheckpoint = {
      ...newCheckpoint(members),
      workflow: { goal: 'financials' as const, peers: [], parallelism: 1 as const, recallEnabled: false },
    };
    const [autoSession] = await db.insert(councilSessions).values({
      owner, ticker: 'AAPL', language: 'en', profileVersion: 1,
      profileSnapshot: config, status: 'running', checkpoint: autoCheckpoint, evidenceSnapshot: seedEvidence,
    }).returning();

    await workflow.execute(owner, autoSession.id);
    assert.equal(publishedCount, 1, 'workflow with bounded tool loop must publish report');

    const runs = await db.select().from(agentRuntimeRuns).where(eq(agentRuntimeRuns.owner, owner));
    assert.equal(runs.length, 3, 'financials, challenge and summary work nodes each run an isolated durable runtime');
    assert.ok(runs.every(r => r.state === 'accepted'));

    const invs = await db.select().from(agentToolInvocations).where(eq(agentToolInvocations.owner, owner));
    assert.equal(invs.length, 1, 'financials node dynamically invoked search_data_library once');
    assert.equal(invs[0].state, 'result_received');
    assert.equal(injectedRepairOnce, true, '1-shot self-repair inside DAG node triggered and recovered cleanly');

    // 2) toolMode: 'prefetch' -> stays on deterministic prefetch path without new runtime runs
    const prefetchCheckpoint = {
      ...newCheckpoint(members),
      workflow: { goal: 'financials' as const, peers: [], parallelism: 1 as const, recallEnabled: false, toolMode: 'prefetch' as const },
    };
    const [prefetchSession] = await db.insert(councilSessions).values({
      owner, ticker: 'AAPL', language: 'en', profileVersion: 1,
      profileSnapshot: config, status: 'running', checkpoint: prefetchCheckpoint, evidenceSnapshot: seedEvidence,
    }).returning();

    await workflow.execute(owner, prefetchSession.id);
    assert.equal(publishedCount, 2, 'prefetch fallback workflow also completes cleanly');
    const runsAfterPrefetch = await db.select().from(agentRuntimeRuns).where(eq(agentRuntimeRuns.owner, owner));
    assert.equal(runsAfterPrefetch.length, 3, 'prefetch mode must not create agent_runtime_runs');
    assert.ok(legacyReviewCalls >= 5, 'reviews and prefetch work nodes use direct single-step JSON generation');
  } finally {
    await client.end();
    await admin.unsafe(`DROP SCHEMA IF EXISTS ${namespace} CASCADE`);
    await admin.end();
  }
});

test('team specialist workKey node receives only its allowedToolIds ceiling inside the durable tool loop', { skip: !databaseUrl }, async () => {
  const f = await makeSourceScopeFixture();
  try {
    await f.publish({
      ...f.config,
      roles: f.config.roles.map(r => r.id === f.b ? { ...r, allowedToolIds: ['search_data_library'] } : r),
    });
    const created = await f.create();
    const session = created.session;
    const workflowStore = new CouncilWorkflowStore(f.db);
    await workflowStore.initialize(session, teamTaskPlan(created.context), () => [SKILL_PIN]);
    const tasks = await workflowStore.list(f.owner, session.id, session.checkpoint!.cycleId);
    const yTask = tasks.find(t => t.assignment?.objective === 'Handle Y')!;
    const yMember = session.profileSnapshot.council!.members.find(m => m.id === yTask.memberId)!;

    const attempt = (await workflowStore.claim(session, yTask, 'work'))!;
    assert.ok(attempt);

    const budget = new LlmBudgetService(f.db);

    let advertisedTools: string[] = [];
    const modelStep = new ModelStepService(
      {
        getLlmConfig: async () => ({
          source: 'user', apiKey: 'fake-key', baseUrl: 'https://fixture.example/v1', fastModel: 'gpt-4o', slowModel: 'gpt-4o',
        }),
      },
      new AiSdkModelAdapter(async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as {
          messages: Array<{ role: string; content: unknown }>;
          tools?: Array<{ function: { name: string } }>;
        };
        advertisedTools = (body.tools ?? []).map(t => t.function.name);
        const toolMsgs = body.messages.filter(m => m.role === 'tool');
        if (!toolMsgs.length) {
          const libTool = (body.tools ?? []).find(t => t.function.name.endsWith('_search_data_library'));
          assert.ok(libTool, 'specialist node must receive its explicitly permitted search_data_library tool');
          return Response.json({
            id: 'team-spec-1', model: 'fake', created: 1,
            choices: [{
              index: 0, finish_reason: 'tool_calls',
              message: {
                role: 'assistant', content: null,
                tool_calls: [{ id: 'spec-search-1', type: 'function', function: { name: libTool.function.name, arguments: JSON.stringify({ query: 'PRIVATE_' }) } }],
              },
            }],
            usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
          });
        }
        const toolRaw = JSON.stringify(toolMsgs.at(-1)!.content);
        assert.match(toolRaw, /PRIVATE_Y_CONTENT/u, 'granted source Y must be returned');
        assert.doesNotMatch(toolRaw, /PRIVATE_X_|PRIVATE_Z_/u, 'ungranted team sources X and Z must never leak');
        const match = toolRaw.match(/"evidenceId":"([^"]+)"/u);
        const citedId = match?.[1] ?? f.refs[1].id;
        return Response.json({
          id: 'team-spec-2', model: 'fake', created: 1,
          choices: [{
            index: 0, finish_reason: 'stop',
            message: {
              role: 'assistant',
              content: JSON.stringify({
                conclusion: 'Specialist Y verified operating cash flow 73.',
                evidenceIds: [citedId],
                asOf: '2020-01-01T00:00:00.000Z',
                currency: 'USD',
                units: 'USD million',
                assumptions: [],
                gaps: [],
                skillVersions: yTask.skills.map(({ id, version, hash }) => ({ id, version, hash })),
                response: { thesis: 'Verified Y', evidencePoints: ['Net cash 73'], risks: ['None'], nextChecks: ['Next'] },
              }),
            },
          }],
          usage: { prompt_tokens: 30, completion_tokens: 15, total_tokens: 45 },
        });
      }),
    );

    const tools = new ResearchToolsService(
      f.db, {} as never, {} as never,
      { getPreferences: async () => ({ autoArchive: false, recallEnabled: false }) } as never,
      new DataLibraryService(f.db, (async () => assert.fail('No external network allowed')) as never),
    );
    const journal = new RuntimeJournalService(f.db, 'fixture-encryption-key-2026');
    const toolRuntime = new CouncilToolRuntimeService(
      f.db, modelStep, { enabled: async () => true } as never, journal,
      new RuntimeDispatchService(budget, f.db), new RuntimeInvocationsService(f.db, 'fixture-encryption-key-2026'),
      tools, { freezeCatalog: async () => ({ descriptors: [], connectionRevisions: {} }) } as never,
      new ToolBudgetService(f.db), budget, new ToolActionsService(f.db),
    );

    assert.equal(await toolRuntime.eligibleWorkflowTask(f.owner, session, yMember, yTask, attempt), true);
    assert.equal(advertisedTools.length, 0);

    const allTasks = await workflowStore.list(f.owner, session.id, session.checkpoint!.cycleId);
    const executed = await toolRuntime.executeWorkflowTask({
      owner: f.owner,
      row: session,
      task: yTask,
      attempt,
      tasks: allTasks,
      member: yMember,
      prompt: [{ role: 'system', content: 'Complete specialist Y task and return JSON.' }],
      context: { task: { id: yTask.id, key: yTask.key }, skills: yTask.skills },
      evidence: session.evidenceSnapshot,
      shouldContinue: async () => true,
      validate: async (text) => {
        const parsed = JSON.parse(text) as { conclusion?: string };
        assert.match(parsed.conclusion ?? '', /73/u);
      },
      activity: async () => undefined,
    });

    assert.equal(advertisedTools.length, 1, 'only search_data_library is exposed to member Y');
    assert.ok(advertisedTools[0].endsWith('_search_data_library'));
    assert.equal(executed.tokens, 75);
    const [taskAfter] = await f.db.select().from(councilResearchTasks).where(eq(councilResearchTasks.id, yTask.id));
    assert.ok(taskAfter);
  } finally {
    await f.dispose();
  }
});


test('real workflow dispatch uses registry defaults and serializes concurrent finite-cost reservations', { skip: !databaseUrl }, async () => {
  const f = await makeSourceScopeFixture();
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let firstExecution: Promise<unknown> | undefined;
  try {
    // Real persisted official endpoint/SKU and absent owner overrides exercise both dispatch guards.
    await f.client`update model_connections set base_url='https://api.openai.com/v1', fast_model='gpt-4o', slow_model='gpt-4o' where id=${f.connection.id}`;
    const budget = new LlmBudgetService(f.db);
    await budget.saveSettings(f.owner, { ...await budget.getSettings(f.owner), inputUsdPerMillion: null, outputUsdPerMillion: null });
    await f.publish({ ...f.config, roles: f.config.roles.map(role => ({ ...role,
      executor: { executionMode: 'model' as const, connectionId: f.connection.id, model: 'gpt-4o', settings: {} }, allowedToolIds: [] })) });
    const created = await f.create();
    // Fixture setup only: a new confirmed ceiling, before any dispatch or receipt exists.
    await f.client`update team_commissions set budget_limit_json=jsonb_set(budget_limit_json,'{ceiling,amount}','"0.02"'::jsonb) where id=${created.commission.id}`;
    const [session] = await f.db.select().from(councilSessions).where(eq(councilSessions.id, created.session.id));
    const store = new CouncilWorkflowStore(f.db);
    await store.initialize(session, teamTaskPlan(created.context), () => [SKILL_PIN]);
    const tasks = await store.list(f.owner, session.id, session.checkpoint!.cycleId);
    const work = tasks.filter(task => task.assignment?.objective === 'Handle X' || task.assignment?.objective === 'Handle Y');
    assert.equal(work.length, 2);
    const attempts = await Promise.all(work.map(task => store.claim(session, task, 'work')));
    assert.ok(attempts.every(Boolean));
    let sends = 0, arrived!: () => void;
    const firstSent = new Promise<void>(resolve => { arrived = resolve; });
    const model = new ModelStepService({ getLlmConfig: async () => ({ source: 'user', apiKey: 'offline-fixture',
      baseUrl: 'https://api.openai.com/v1', fastModel: 'gpt-4o', slowModel: 'gpt-4o' }) }, new AiSdkModelAdapter(async () => {
      sends++;
      assert.equal(sends, 1, 'the competing over-ceiling reservation must never reach transport');
      arrived(); await held;
      return Response.json({ id: 'offline-price-receipt', model: 'gpt-4o', created: 1,
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: '{"conclusion":"Offline finding"}' } }],
        usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 } });
    }));
    const journal = new RuntimeJournalService(f.db, 'workflow-pricing-fixture-key-2026');
    const dispatch = new RuntimeDispatchService(budget, f.db);
    const reserve = dispatch.reserve.bind(dispatch);
    let rejectedReason = '';
    dispatch.reserve = async (...args) => {
      try { return await reserve(...args); }
      catch (error) { rejectedReason = error instanceof Error ? error.message : String(error); throw error; }
    };
    const tools = new ResearchToolsService(f.db, {} as never, {} as never,
      { getPreferences: async () => ({ autoArchive: false, recallEnabled: false }) } as never, new DataLibraryService(f.db));
    const runtime = new CouncilToolRuntimeService(f.db, model, { enabled: async () => true } as never, journal,
      dispatch, new RuntimeInvocationsService(f.db, 'workflow-pricing-fixture-key-2026'), tools,
      { freezeCatalog: async () => ({ descriptors: [], connectionRevisions: {} }) } as never,
      new ToolBudgetService(f.db), budget, new ToolActionsService(f.db));
    const execute = async (index: number) => {
      const task = work[index], attempt = attempts[index]!;
      const member = session.profileSnapshot.council!.members.find(item => item.id === task.memberId)!;
      assert.equal(await runtime.eligibleWorkflowTask(f.owner, session, member, task, attempt), true);
      return runtime.executeWorkflowTask({ owner: f.owner, row: session, task, attempt, tasks, member,
        prompt: [{ role: 'system', content: 'Return the offline fixture finding.' }],
        context: { task: { id: task.id, key: task.key }, skills: task.skills }, evidence: session.evidenceSnapshot,
        shouldContinue: async () => true, validate: async text => { assert.match(text, /Offline finding/u); }, activity: async () => {} });
    };
    firstExecution = execute(0);
    await Promise.race([firstSent, firstExecution.then(() => { throw new Error('first dispatch did not enter transport'); })]);
    await assert.rejects(execute(1));
    assert.equal(rejectedReason, 'TEAM_BUDGET_BLOCKED');
    const reserved = await f.client`select status,cost_usd,input_rate,output_rate from llm_budget_usage where owner=${f.owner} and task_id=${created.commission.rootBudgetTaskId}`;
    assert.equal(reserved.length, 1, 'the competing reservation and journal intent roll back atomically');
    assert.equal(reserved[0].status, 'reserved');
    assert.equal(reserved[0].input_rate, '2.50000000');
    assert.equal(reserved[0].output_rate, '10.00000000');
    assert.ok(Number(reserved[0].cost_usd) > 0.01 && Number(reserved[0].cost_usd) <= 0.02);
    assert.equal(sends, 1);
    release(); await firstExecution;
    const settled = await f.client`select status,cost_usd from llm_budget_usage where owner=${f.owner} and task_id=${created.commission.rootBudgetTaskId}`;
    assert.equal(settled.length, 1);
    assert.equal(settled[0].status, 'completed');
    assert.equal(settled[0].cost_usd, '0.00015000');
  } finally {
    release(); await firstExecution?.catch(() => {});
    await f.dispose();
  }
});

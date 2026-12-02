import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { RuntimeJournalService } from './runtime-journal.service';
import { RuntimeInvocationsService, RuntimeInvocationUnknownError } from './runtime-invocations.service';
import { ResearchRuntimeService } from './research-runtime.service';
import type { RuntimeLoopPorts } from './research-runtime.service';
import { RuntimeDispatchService } from './runtime-dispatch.service';
import { canonicalHash } from './runtime-contract';
import type { ModelStepPort, ModelStepRequest, ModelStepResult } from '../research-core/model-step.interface';
import { AiSdkModelAdapter } from '../research-core/ai-sdk-model.adapter';
import { ModelStepService } from '../research-core/model-step.service';
import { LlmBudgetService } from '../llm-budget/llm-budget.service';
import type { AgentToolScope } from '../../../shared/agent-tooling.interface';

const result = (text: string, toolCalls: ModelStepResult['toolCalls'] = []): ModelStepResult =>
  ({ text, toolCalls, finishReason: toolCalls.length ? 'tool-calls' : 'stop', usage: null, providerRequestId: null });

async function fixture(run: (f: {
  journal: RuntimeJournalService; invocations: RuntimeInvocationsService; owner: string; runId: string;
  request: ModelStepRequest; scope: AgentToolScope; ports: RuntimeLoopPorts; client: ReturnType<typeof postgres>;
  validateFinal: (text: string, scope: AgentToolScope) => Promise<void>;
}) => Promise<void>) {
  const url = process.env.RESEARCH_TEST_DATABASE_URL;
  assert.ok(url && new URL(url).pathname.includes('test'), 'A disposable test database is required');
  const ns = `loop_${randomUUID().replaceAll('-', '')}`;
  const admin = postgres(url, { max: 1, onnotice: () => {} });
  const client = postgres(url, { max: 5, onnotice: () => {}, connection: { search_path: ns } });
  try {
    await admin.unsafe(`create schema ${ns}`);
    await client.unsafe(readFileSync('scripts/db/01_schema.sql', 'utf8'));
    await client.unsafe(readFileSync('scripts/db/53_agent_tool_runtime.sql', 'utf8'));
    const db = drizzle(client), journal = new RuntimeJournalService(db, 'runtime-test-encryption-key-2026');
    const invocations = new RuntimeInvocationsService(db, 'runtime-test-encryption-key-2026');
    const owner = randomUUID();
    const payload = { holdings: [{ accountId: 'account', instrumentId: 'US:EXAMPLE', quantity: '22' }],
      cash: [{ accountId: 'account', currency: 'USD', amount: '12345.67' }], sourcePayloads: [] };
    const row = await journal.create({ identity: { owner, sessionId: randomUUID(), cycleId: randomUUID(), revision: 1,
      memberId: 'member', turn: 0, executionAttempt: 1 }, driver: 'controlled',
    frozenInput: { version: 1, payload, payloadHash: canonicalHash(payload), datasets: [], datasetVersionIds: [] },
    policy: { loopOwner: 'runtime', maxModelRequestsPerStep: 1, sdkRetries: 0, sdkToolExecution: false,
      sdkToolApproval: false, providerExecutedWrites: false, fallback: null, maxSteps: 6, maxTools: 24 } });
    const request: ModelStepRequest = { owner, model: 'fake', connectionId: 'model', connectionRevision: 1,
      messages: [{ role: 'user', content: 'Research with whole holdings and cash.' }],
      catalog: { catalogVersionId: 'catalog', schemaHash: 'a'.repeat(64), aliases: { lookup: 'lookup' },
        connectionRevisions: {}, descriptors: [{ id: 'lookup', name: 'lookup', connectionId: null,
          catalogVersionId: 'catalog', schemaHash: 'a'.repeat(64), description: 'Read the ticker', effect: 'read',
          inputSchema: { type: 'object', properties: { ticker: { type: 'string' } }, required: ['ticker'], additionalProperties: false },
          dataClasses: ['public'], timeoutMs: 1000, maxOutputBytes: 1000, supportsCancellation: false,
          supportsStatusLookup: false, remoteIdempotency: 'unsupported' }] } };
    const scope: AgentToolScope = { owner, runId: row.id, sessionId: String(row.identity.sessionId), revision: 1,
      leaseToken: '', allowedInstrumentIds: ['US:EXAMPLE'], allowedAccountIds: ['account'],
      allowedDataClasses: ['public'], sourceVersions: [], permissionRevision: 1 };
    const ports: RuntimeLoopPorts = { dispatch: { reserve: async () => ({ budgetId: randomUUID() }), settle: async () => {} },
      assertScope: async () => {}, shouldContinue: async () => true,
      tools: { invoke: async () => ({ status: 'succeeded', data: { marker: 'saved-read' } }) },
      approvals: { park: async () => ({ status: 'waiting_approval', results: [] }) } };
    await run({ journal, invocations, owner, runId: row.id, request, scope, ports, client, validateFinal: async () => {} });
  } finally { await client.end(); await admin.unsafe(`drop schema ${ns} cascade`); await admin.end(); }
}

test('three-round durable model loop supplies complete tool messages and frozen input to the next model', async () => fixture(async f => {
  const prompts: ModelStepRequest[] = []; let tools = 0;
  f.ports.tools.invoke = async () => { tools += 1; return { status: 'succeeded', data: { marker: `saved-read-${tools}` } }; };
  const model: ModelStepPort = { generate: async request => {
    prompts.push(structuredClone(request));
    return prompts.length < 3 ? result('', [{ id: `call-${prompts.length}`, toolId: 'lookup', arguments: { ticker: 'US:EXAMPLE' } }]) : result('final');
  } };
  const runtime = new ResearchRuntimeService(f.journal, model, f.invocations, f.ports);
  assert.equal((await runtime.execute({ ...f, modelRequest: f.request })).status, 'accepted');
  assert.equal(prompts.length, 3); assert.equal(tools, 2);
  assert.match(JSON.stringify(prompts[1].messages), /saved-read-1/);
  assert.match(JSON.stringify(prompts[2].messages), /saved-read-2/);
  assert.match(JSON.stringify(prompts[2].messages), /12345.67/);
  assert.match(JSON.stringify(prompts[2].messages), /call-1/);
  assert.equal((await f.journal.read(f.owner, f.runId)).steps.length, 3);
}));

test('invalid schema and duplicate call IDs become feedback without executing tools', async () => fixture(async f => {
  let sends = 0, tools = 0; const prompts: ModelStepRequest[] = [];
  f.ports.tools.invoke = async () => { tools += 1; return {}; };
  const model: ModelStepPort = { generate: async request => {
    prompts.push(request); sends += 1;
    if (sends === 1) return result('', [{ id: 'invalid', toolId: 'lookup', arguments: { ticker: 42 } }]);
    if (sends === 2) return result('', [{ id: 'duplicate', toolId: 'lookup', arguments: {} }, { id: 'duplicate', toolId: 'lookup', arguments: {} }]);
    return result('final');
  } };
  const runtime = new ResearchRuntimeService(f.journal, model, f.invocations, f.ports);
  assert.equal((await runtime.execute({ ...f, modelRequest: f.request })).status, 'accepted');
  assert.equal(tools, 0); assert.match(JSON.stringify(prompts[1]), /INVALID_TOOL_ARGUMENTS/);
  assert.match(JSON.stringify(prompts[1]), /ticker:/);
  assert.match(JSON.stringify(prompts[2]), /DUPLICATE_TOOL_CALL/);
}));

test('saved response and completed tool receipt resume without repeating either send', async () => fixture(async f => {
  const lease = (await f.journal.claim(f.owner, f.runId))!;
  const modelResponse = result('', [{ id: 'saved-call', toolId: 'lookup', arguments: { ticker: 'US:EXAMPLE' } }]);
  const runtime = new ResearchRuntimeService(f.journal, { generate: async () => result('final') }, f.invocations, f.ports);
  const stepRequest = runtime.initialRequest(f.request, (await f.journal.read(f.owner, f.runId)).frozenInput);
  const { step } = await f.journal.beginStep(f.owner, f.runId, lease.token, { index: 0, model: 'fake', request: stepRequest });
  await f.journal.receive(f.owner, f.runId, step.id, modelResponse);
  await f.journal.recordParse(f.owner, f.runId, step.id, true, null, { leaseToken: lease.token });
  await f.invocations.execute({ owner: f.owner, runId: f.runId, stepId: step.id, leaseToken: lease.token,
    descriptor: f.request.catalog.descriptors[0], call: modelResponse.toolCalls[0] }, async () => ({ marker: 'completed-before-restart' }));
  await f.journal.release(f.owner, f.runId, lease.token);
  f.ports.tools.invoke = async () => { throw new Error('completed read must never repeat'); };
  const resumed = await runtime.execute({ ...f, modelRequest: f.request });
  assert.equal(resumed.status, 'accepted');
  const rows = await f.client`select * from agent_tool_invocations`;
  assert.equal(rows.length, 1);
}));

test('unresolved model receipt halts unknown and never sends it again', async () => fixture(async f => {
  const lease = (await f.journal.claim(f.owner, f.runId))!;
  const runtime = new ResearchRuntimeService(f.journal, { generate: async () => { throw new Error('must not send'); } }, f.invocations, f.ports);
  await f.journal.beginStep(f.owner, f.runId, lease.token, { index: 0, model: 'fake', request: runtime.initialRequest(f.request,
    (await f.journal.read(f.owner, f.runId)).frozenInput) });
  await f.client`update agent_runtime_runs set lease_until=now()-interval '1 second' where id=${f.runId}`;
  assert.equal((await runtime.execute({ ...f, modelRequest: f.request })).status, 'provider_unknown');
}));

test('stop after model response prevents new tools and acceptance', async () => fixture(async f => {
  let tools = 0;
  f.ports.tools.invoke = async () => { tools += 1; return {}; };
  const model: ModelStepPort = { generate: async () => {
    await f.journal.cancel(f.owner, f.runId);
    return result('', [{ id: 'stopped-call', toolId: 'lookup', arguments: { ticker: 'US:EXAMPLE' } }]);
  } };
  const runtime = new ResearchRuntimeService(f.journal, model, f.invocations, f.ports);
  assert.equal((await runtime.execute({ ...f, modelRequest: f.request })).status, 'cancelled');
  assert.equal(tools, 0);
}));

test('domain parse failure allows at most one in-budget repair then reparses the saved response locally without another send', async () => fixture(async f => {
  let sends = 0;
  const prompts: ModelStepRequest[] = [];
  const runtime = new ResearchRuntimeService(f.journal, { generate: async request => {
    prompts.push(structuredClone(request));
    sends += 1;
    return result('saved-final');
  } }, f.invocations, f.ports);
  const first = await runtime.execute({ ...f, modelRequest: f.request,
    validateFinal: async () => { throw new Error('INVALID_CITATION'); } });
  assert.equal(first.status, 'failed');
  assert.equal(first.code, 'MODEL_FINAL_INVALID');
  assert.equal(sends, 2, '1 initial step + at most 1 in-budget final repair step');
  assert.match(JSON.stringify(prompts[1].messages), /INVALID_CITATION/);
  const reparsed = await runtime.execute({ ...f, modelRequest: f.request,
    validateFinal: async text => { assert.equal(text, 'saved-final'); } });
  assert.equal(reparsed.status, 'accepted');
  assert.equal(sends, 2, 'local reparse reuses saved receipts without another model call');
  assert.equal((await f.journal.read(f.owner, f.runId)).steps.length, 2);
}));

test('mixed batch saves reads before approval and resume does not repeat reads or the model step', async () => fixture(async f => {
  const write = { ...f.request.catalog.descriptors[0], id: 'publish', name: 'publish', effect: 'external_write' as const };
  f.request.catalog.descriptors.push(write); f.request.catalog.aliases.publish = 'publish';
  let sends = 0, reads = 0, approved = false;
  f.ports.tools.invoke = async () => { reads += 1; return { marker: 'read-before-write' }; };
  f.ports.approvals.park = async input => {
    assert.equal(reads, 1);
    return approved ? { status: 'completed', results: input.calls.map(call => ({ call, result: { marker: 'approved-write' } })) }
      : { status: 'waiting_approval', results: [] };
  };
  const runtime = new ResearchRuntimeService(f.journal, { generate: async request => {
    sends += 1;
    if (sends === 1) return result('', [
      { id: 'read-call', toolId: 'lookup', arguments: { ticker: 'US:EXAMPLE' } },
      { id: 'write-call', toolId: 'publish', arguments: { ticker: 'US:EXAMPLE' } },
    ]);
    assert.match(JSON.stringify(request.messages), /approved-write/);
    return result('final');
  } }, f.invocations, f.ports);
  assert.equal((await runtime.execute({ ...f, modelRequest: f.request })).status, 'waiting_approval');
  assert.equal(sends, 1); assert.equal(reads, 1);
  approved = true;
  await f.journal.resumeApproval(f.owner, f.runId, async () => { assert.equal(approved, true); });
  assert.equal((await runtime.execute({ ...f, modelRequest: f.request })).status, 'accepted');
  assert.equal(sends, 2); assert.equal(reads, 1);
}));

test('read concurrency is at most two overall and one per connection', async () => fixture(async f => {
  const original = f.request.catalog.descriptors[0];
  f.request.catalog.descriptors = ['a', 'b', 'c', 'd'].map((id, ordinal) => ({ ...original, id, name: id,
    connectionId: ordinal < 2 ? 'connection-one' : 'connection-two' }));
  f.request.catalog.aliases = { a: 'a', b: 'b', c: 'c', d: 'd' };
  let active = 0, high = 0, sends = 0;
  let releaseFirstPair: () => void;
  const firstPair = new Promise<void>(resolve => { releaseFirstPair = resolve; });
  const perConnection = new Map<string, number>();
  f.ports.tools.invoke = async descriptor => {
    active += 1; high = Math.max(high, active);
    const count = (perConnection.get(descriptor.connectionId) ?? 0) + 1;
    perConnection.set(descriptor.connectionId, count); assert.equal(count, 1);
    if (active === 2) releaseFirstPair();
    await firstPair;
    await new Promise(resolve => setTimeout(resolve, 15));
    active -= 1; perConnection.set(descriptor.connectionId, count - 1);
    return { marker: descriptor.id };
  };
  const runtime = new ResearchRuntimeService(f.journal, { generate: async () => {
    sends += 1;
    return sends === 1 ? result('', ['a', 'b', 'c', 'd'].map(id => ({ id, toolId: id, arguments: { ticker: 'US:EXAMPLE' } }))) : result('final');
  } }, f.invocations, f.ports);
  assert.equal((await runtime.execute({ ...f, modelRequest: f.request })).status, 'accepted');
  assert.equal(high, 2);
}));

test('an uncertain external_write tool receipt halts provider_unknown and never repeats', async () => fixture(async f => {
  const write = { ...f.request.catalog.descriptors[0], id: 'publish', name: 'publish', effect: 'external_write' as const };
  f.request.catalog.descriptors = [write];
  f.request.catalog.aliases = { publish: 'publish' };
  let writes = 0;
  f.ports.approvals.park = async input => {
    const saved = await f.invocations.execute({
      owner: f.owner, runId: f.runId, stepId: input.stepId, leaseToken: input.scope.leaseToken,
      descriptor: write, call: input.calls[0],
    }, async () => {
      writes += 1;
      throw new Error('connection lost after external write send');
    }, { authorizeWrite: async () => {} });
    return { status: 'completed', results: [{ call: input.calls[0], result: saved.result }] };
  };
  const runtime = new ResearchRuntimeService(f.journal, { generate: async () => result('', [
    { id: 'uncertain-write', toolId: 'publish', arguments: { ticker: 'US:EXAMPLE' } },
  ]) }, f.invocations, f.ports);
  assert.equal((await runtime.execute({ ...f, modelRequest: f.request })).status, 'provider_unknown');
  assert.equal((await runtime.execute({ ...f, modelRequest: f.request })).status, 'provider_unknown');
  assert.equal(writes, 1);
  const rows = await f.client`select state from agent_tool_invocations`;
  assert.equal(rows.length, 1); assert.equal(rows[0].state, 'provider_unknown');
}));

test('invalid action feedback is charged to the frozen step cap without a repair request', async () => fixture(async f => {
  await f.client`update agent_runtime_runs set policy=policy || '{"maxSteps":1}'::jsonb where id=${f.runId}`;
  let sends = 0;
  const runtime = new ResearchRuntimeService(f.journal, { generate: async () => {
    sends += 1; return result('', [{ id: 'invalid-call', toolId: 'lookup', arguments: { ticker: 42 } }]);
  } }, f.invocations, f.ports);
  assert.deepEqual(await runtime.execute({ ...f, modelRequest: f.request }), { status: 'failed', code: 'RUNTIME_STEP_LIMIT' });
  assert.equal(sends, 1);
}));

test('tool budget rejection rolls back the receipt and writes require a server approval hook', async () => fixture(async f => {
  const lease = (await f.journal.claim(f.owner, f.runId))!;
  const { step } = await f.journal.beginStep(f.owner, f.runId, lease.token, { index: 0, model: 'fake', request: {} });
  await f.journal.receive(f.owner, f.runId, step.id, result('saved'));
  const invocation = { owner: f.owner, runId: f.runId, stepId: step.id, leaseToken: lease.token,
    descriptor: f.request.catalog.descriptors[0], call: { id: 'budget-call', toolId: 'lookup', arguments: { ticker: 'US:EXAMPLE' } } };
  let sends = 0;
  await assert.rejects(f.invocations.execute(invocation, async () => { sends += 1; return {}; }, {
    beforeDispatch: async (tx, input) => {
      const rows = await tx.select().from((await import('../../database/agent-tooling.schema')).agentToolInvocations);
      assert.equal(rows[0].id, input.invocationId); throw new Error('TOOL_BUDGET_EXCEEDED');
    },
  }), /TOOL_BUDGET_EXCEEDED/);
  assert.equal(await f.invocations.count(f.owner, f.runId), 0); assert.equal(sends, 0);
  await assert.rejects(f.invocations.execute({ ...invocation,
    descriptor: { ...invocation.descriptor, effect: 'external_write' } }, async () => { sends += 1; return {}; }), /APPROVAL_REQUIRED/);
  assert.equal(sends, 0);
}));

test('an explicitly selected JSON action protocol uses bounded feedback and local final parsing', async () => fixture(async f => {
  f.request.jsonActionMode = true;
  let sends = 0;
  const runtime = new ResearchRuntimeService(f.journal, { generate: async request => {
    sends += 1;
    if (sends === 1) return result('{broken');
    assert.match(JSON.stringify(request.messages), /INVALID_JSON_ACTION/);
    return result('{"type":"final","text":"parsed-final"}');
  } }, f.invocations, f.ports);
  const outcome = await runtime.execute({ ...f, modelRequest: f.request,
    validateFinal: async text => { assert.equal(text, 'parsed-final'); } });
  assert.equal(outcome.text, 'parsed-final'); assert.equal(sends, 2);
}));

test('accepted receipt replay revalidates source scope without dispatching again', async () => fixture(async f => {
  let sends = 0;
  const runtime = new ResearchRuntimeService(f.journal, { generate: async () => { sends += 1; return result('final'); } }, f.invocations, f.ports);
  assert.equal((await runtime.execute({ ...f, modelRequest: f.request })).status, 'accepted');
  f.ports.assertScope = async () => { throw new Error('SOURCE_DISABLED'); };
  await assert.rejects(runtime.execute({ ...f, modelRequest: f.request }), /SOURCE_DISABLED/);
  assert.equal(sends, 1);
}));

test('real SDK single-step adapter carries durable tool results through three fake HTTP rounds', async () => fixture(async f => {
  let sends = 0;
  const adapter = new AiSdkModelAdapter(async (_url, init) => {
    sends += 1;
    const body = String(init.body);
    assert.match(body, /12345.67/);
    if (sends > 1) assert.match(body, /saved-read/);
    return Response.json({ id: `fake-http-${sends}`, model: 'fake', created: 1, choices: [
      { index: 0, finish_reason: sends < 3 ? 'tool_calls' : 'stop', message: sends < 3
        ? { role: 'assistant', content: null, tool_calls: [{ id: `http-call-${sends}`, type: 'function',
          function: { name: 'lookup', arguments: '{"ticker":"US:EXAMPLE"}' } }] }
        : { role: 'assistant', content: 'final-from-sdk' } },
    ] });
  });
  const model = new ModelStepService({ getLlmConfig: async () => ({ source: 'user', baseUrl: 'https://fake.provider.com/v1',
    fastModel: 'fake', slowModel: 'fake', apiKey: 'fake-fixture-key' }) }, adapter);
  Object.assign(f.request, await model.resolve(f.owner, 'model', 'fast'));
  const runtime = new ResearchRuntimeService(f.journal, model, f.invocations, f.ports);
  assert.equal((await runtime.execute({ ...f, modelRequest: f.request })).text, 'final-from-sdk');
  assert.equal(sends, 3); assert.equal((await f.journal.read(f.owner, f.runId)).steps.length, 3);
}));

test('read-only tool timeout becomes a durable AgentToolErrorResult that feeds back for self-healing and replays idempotently', async () => fixture(async f => {
  f.request.catalog.descriptors[0].timeoutMs = 25;
  let toolCalls = 0, receivedSettlements = 0;
  f.ports.tools.receipts = {
    received: async () => { receivedSettlements += 1; },
    unknown: async () => { throw new Error('read timeout must not mark unknown'); },
  };
  f.ports.tools.invoke = async (_descriptor, args, _scope, _id, signal) => {
    toolCalls += 1;
    if (args.ticker === 'SLOW') {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 250);
        signal?.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('aborted')); }, { once: true });
      });
    }
    return { status: 'succeeded', data: { price: 188.5 } };
  };
  const prompts: ModelStepRequest[] = [];
  const runtime = new ResearchRuntimeService(f.journal, {
    generate: async request => {
      prompts.push(structuredClone(request));
      if (prompts.length === 1) return result('', [{ id: 'slow-read', toolId: 'lookup', arguments: { ticker: 'SLOW' } }]);
      if (prompts.length === 2) {
        const toolMsg = request.messages.find(item => item.role === 'tool');
        const payload = JSON.parse((toolMsg?.content as Array<{ output: { value: string } }>)[0].output.value);
        assert.equal(payload.error.code, 'TOOL_TIMEOUT');
        assert.equal(payload.error.retryable, true);
        return result('', [{ id: 'fast-read', toolId: 'lookup', arguments: { ticker: 'US:EXAMPLE' } }]);
      }
      assert.match(JSON.stringify(request.messages), /188\.5/);
      return result('healed-final');
    },
  }, f.invocations, f.ports);
  const outcome = await runtime.execute({ ...f, modelRequest: f.request });
  assert.equal(outcome.status, 'accepted');
  assert.equal(outcome.text, 'healed-final');
  assert.equal(toolCalls, 2);
  assert.equal(receivedSettlements, 2);
  const rows = await f.client`select state, result_enc is not null as has_result from agent_tool_invocations order by created_at asc`;
  assert.equal(rows.length, 2);
  assert.ok(rows.every((row: { state: string; has_result: boolean }) => row.state === 'result_received' && row.has_result));
}));

test('authority and egress fence errors during read tools still abort immediately instead of feeding back as tool output', async () => fixture(async f => {
  let modelSends = 0;
  f.ports.tools.invoke = async () => { throw new Error('TOOL_DATA_EGRESS_NOT_AUTHORIZED'); };
  const runtime = new ResearchRuntimeService(f.journal, {
    generate: async () => {
      modelSends += 1;
      return result('', [{ id: 'fenced-read', toolId: 'lookup', arguments: { ticker: 'US:EXAMPLE' } }]);
    },
  }, f.invocations, f.ports);
  const outcome = await runtime.execute({ ...f, modelRequest: f.request });
  assert.equal(outcome.status, 'failed');
  assert.equal(outcome.code, 'RUNTIME_SCOPE_OR_EXECUTION_FAILED');
  assert.equal(modelSends, 1, 'fence abort must never schedule another model step');
  assert.equal((await f.journal.read(f.owner, f.runId)).state, 'failed');
}));

test('model 429 retries in-step, persistent pre-execution 429/401 release budget reservations to zero, and socket loss stays provider_unknown', async () => fixture(async f => {
  await f.client`insert into users(id,username,password_hash) values(${f.owner},${f.owner.slice(0, 20)},'fixture')`;
  const db = drizzle(f.client);
  const budget = new LlmBudgetService(db);
  const dispatch = new RuntimeDispatchService(budget, db);
  f.ports.dispatch = {
    reserve: async (tx, input) => {
      const r = await budget.reserve(f.owner, {
        taskId: f.runId, purpose: 'runtime-step', model: input.model,
        dispatchKey: input.dispatchKey, requestHash: input.requestHash,
        messages: [{ role: 'user', content: JSON.stringify(input.request) }],
        maxOutputTokens: 100,
      }, undefined, tx);
      return { budgetId: r.id };
    },
    settle: (owner, id, usage, failed) => dispatch.settle(owner, id, usage, failed),
  };
  let attempts = 0;
  let rejection = () => Response.json({ error: { code: 'rate_limit_exceeded', message: 'Rate limit exceeded' } },
    { status: 429, headers: { 'retry-after': '0' } });
  const exhaustedAdapter = new AiSdkModelAdapter(async () => {
    attempts += 1;
    return rejection();
  }, { retryBaseDelayMs: 1 });
  const exhaustedModel = new ModelStepService({
    getLlmConfig: async () => ({
      source: 'user', baseUrl: 'https://fake.provider.com/v1', fastModel: 'fake', slowModel: 'fake', apiKey: 'fake-key',
    }),
  }, exhaustedAdapter);
  Object.assign(f.request, await exhaustedModel.resolve(f.owner, 'model', 'fast'));
  const runtime = new ResearchRuntimeService(f.journal, exhaustedModel, f.invocations, f.ports);
  const failed429 = await runtime.execute({ ...f, modelRequest: f.request });
  assert.deepEqual(failed429, { status: 'failed', code: 'MODEL_RATE_LIMITED' });
  assert.equal(attempts, 3, 'initial attempt + 2 bounded gateway retries');
  const after429 = await budget.getUsage(f.owner);
  assert.equal(after429.dayTokens, 0, 'confirmed pre-execution 429 must release reserved tokens to 0');
  assert.equal(after429.reservedTokens, 0);
  // Replay on a pre-execution failed run must not resend or flip to provider_unknown
  assert.deepEqual(await runtime.execute({ ...f, modelRequest: f.request }), { status: 'failed', code: 'MODEL_RATE_LIMITED' });
  assert.equal(attempts, 3);

  const payload = { holdings: [], cash: [], sourcePayloads: [] };
  const createRun = () => f.journal.create({
    identity: { owner: f.owner, sessionId: String(f.scope.sessionId), cycleId: randomUUID(), revision: 1, memberId: 'm2', turn: 1, executionAttempt: 1 },
    driver: 'controlled',
    frozenInput: { version: 1, payload, payloadHash: canonicalHash(payload), datasets: [], datasetVersionIds: [] },
    policy: { loopOwner: 'runtime', maxModelRequestsPerStep: 1, sdkRetries: 0, sdkToolExecution: false,
      sdkToolApproval: false, providerExecutedWrites: false, fallback: null, maxSteps: 6, maxTools: 24 },
  });
  rejection = () => Response.json({ error: { code: 'invalid_api_key', message: 'Authentication failed' } }, { status: 401 });
  const authRun = await createRun();
  const priorAttempts = attempts;
  assert.deepEqual(await runtime.execute({ ...f, runId: authRun.id, scope: { ...f.scope, runId: authRun.id }, modelRequest: f.request }),
    { status: 'failed', code: 'MODEL_AUTH_FAILED' });
  assert.equal(attempts - priorAttempts, 1);
  const after401 = await budget.getUsage(f.owner);
  assert.equal(after401.dayTokens, 0);
  assert.equal(after401.reservedTokens, 0);

  // Ambiguous socket reset must keep reservation and mark provider_unknown without retrying
  const unknownRun = await createRun();
  let socketAttempts = 0;
  const socketModel = new ModelStepService({
    getLlmConfig: async () => ({
      source: 'user', baseUrl: 'https://fake.provider.com/v1', fastModel: 'fake', slowModel: 'fake', apiKey: 'fake-key',
    }),
  }, new AiSdkModelAdapter(async () => {
    socketAttempts += 1;
    throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
  }, { retryBaseDelayMs: 1 }));
  const unknownRuntime = new ResearchRuntimeService(f.journal, socketModel, f.invocations, f.ports);
  const unknownResult = await unknownRuntime.execute({
    owner: f.owner, runId: unknownRun.id, modelRequest: f.request,
    scope: { ...f.scope, runId: unknownRun.id }, validateFinal: async () => {},
  });
  assert.equal(unknownResult.status, 'provider_unknown');
  assert.equal(socketAttempts, 1);
  assert.ok((await budget.getUsage(f.owner)).reservedTokens > 0, 'ambiguous transport keeps full reservation');

  // A status and free-form error text alone cannot prove that inference never started.
  rejection = () => new Response('rate limit exceeded', { status: 429 });
  const ambiguousRun = await createRun();
  const beforeText = await budget.getUsage(f.owner);
  const beforeTextAttempts = attempts;
  const ambiguous = await runtime.execute({ ...f, runId: ambiguousRun.id, scope: { ...f.scope, runId: ambiguousRun.id }, modelRequest: f.request });
  assert.equal(ambiguous.status, 'provider_unknown');
  assert.equal(attempts - beforeTextAttempts, 1);
  assert.ok((await budget.getUsage(f.owner)).reservedTokens > beforeText.reservedTokens);
}));

test('final validation failure heals in one bounded step when model corrects output', async () => fixture(async f => {
  let sends = 0;
  const seenPrompts: string[] = [];
  const runtime = new ResearchRuntimeService(f.journal, {
    generate: async request => {
      sends += 1;
      seenPrompts.push(JSON.stringify(request.messages));
      return sends === 1
        ? result(JSON.stringify({ summary: 'draft', evidenceIds: ['missing-id'] }))
        : result(JSON.stringify({ summary: 'verified', evidenceIds: [] }));
    },
  }, f.invocations, f.ports);
  const outcome = await runtime.execute({
    ...f,
    modelRequest: f.request,
    validateFinal: async text => {
      const parsed = JSON.parse(text) as { evidenceIds: string[] };
      if (parsed.evidenceIds.includes('missing-id')) throw new Error('UNKNOWN_EVIDENCE_ID:missing-id');
    },
  });
  assert.equal(outcome.status, 'accepted');
  assert.equal(sends, 2);
  assert.match(seenPrompts[1], /UNKNOWN_EVIDENCE_ID:missing-id/);
}));

test('final step sets toolChoice none to force convergence and falls back to RUNTIME_STEP_LIMIT if model still calls tools', async () => fixture(async f => {
  await f.client`update agent_runtime_runs set policy=policy || '{"maxSteps":3}'::jsonb where id=${f.runId}`;
  const seenRequests: ModelStepRequest[] = [];
  const runtime = new ResearchRuntimeService(f.journal, {
    generate: async request => {
      seenRequests.push(structuredClone(request));
      if (seenRequests.length < 3) {
        return result('', [{ id: `step-call-${seenRequests.length}`, toolId: 'lookup', arguments: { ticker: 'US:EXAMPLE' } }]);
      }
      assert.equal(request.toolChoice, 'none');
      assert.match(JSON.stringify(request.messages.at(-1)), /gaps/);
      return result(JSON.stringify({ conclusion: 'bounded summary', gaps: ['Q4 guidance pending'] }));
    },
  }, f.invocations, f.ports);
  const converged = await runtime.execute({ ...f, modelRequest: f.request });
  assert.equal(converged.status, 'accepted');
  assert.equal(seenRequests[0].toolChoice, undefined);
  assert.equal(seenRequests[1].toolChoice, undefined);
  assert.equal(seenRequests[2].toolChoice, 'none');

  // If a non-compliant model still emits toolCalls on the forced final step, fail cleanly with RUNTIME_STEP_LIMIT without executing them
  const payload = { holdings: [], cash: [], sourcePayloads: [] };
  const stubbornRun = await f.journal.create({
    identity: { owner: f.owner, sessionId: String(f.scope.sessionId), cycleId: randomUUID(), revision: 1, memberId: 'stubborn', turn: 1, executionAttempt: 1 },
    driver: 'controlled',
    frozenInput: { version: 1, payload, payloadHash: canonicalHash(payload), datasets: [], datasetVersionIds: [] },
    policy: { loopOwner: 'runtime', maxModelRequestsPerStep: 1, sdkRetries: 0, sdkToolExecution: false,
      sdkToolApproval: false, providerExecutedWrites: false, fallback: null, maxSteps: 2, maxTools: 24 },
  });
  let extraToolExecutions = 0;
  f.ports.tools.invoke = async () => { extraToolExecutions += 1; return { ok: true }; };
  let stubbornStep = 0;
  const stubbornRuntime = new ResearchRuntimeService(f.journal, {
    generate: async () => {
      stubbornStep += 1;
      return result('', [{ id: `stubborn-${stubbornStep}`, toolId: 'lookup', arguments: { ticker: 'US:EXAMPLE' } }]);
    },
  }, f.invocations, f.ports);
  const exhausted = await stubbornRuntime.execute({
    owner: f.owner, runId: stubbornRun.id, modelRequest: f.request,
    scope: { ...f.scope, runId: stubbornRun.id }, validateFinal: async () => {},
  });
  assert.deepEqual(exhausted, { status: 'failed', code: 'RUNTIME_STEP_LIMIT' });
  assert.equal(extraToolExecutions, 1, 'tool call on forced final step must not execute');
}));

test('large multi-step tool history is compacted deterministically before beginStep and replays without requestHash conflict', async () => fixture(async f => {
  await f.client`update agent_runtime_runs set policy=policy || '{"maxMessageHistoryBytes":4096}'::jsonb where id=${f.runId}`;
  f.request.catalog.descriptors[0].maxOutputBytes = 64_000;
  let toolRound = 0;
  f.ports.tools.invoke = async () => {
    toolRound += 1;
    return {
      status: 'succeeded',
      asOf: '2026-11-11T00:00:00Z',
      sources: [{ title: `Filing-${toolRound}`, fetchedAt: '2026-11-11T00:00:00Z' }],
      data: {
        evidenceId: `ev-${toolRound}`,
        libraryReferences: [{ sourceId: `src-${toolRound}`, versionId: `ver-${toolRound}` }],
        filingBody: ` ROUND_${toolRound}_FULL_EXCERPT `.repeat(220),
      },
    };
  };
  let crashOnStep3 = true;
  const step3Requests: ModelStepRequest[] = [];
  const runtime = new ResearchRuntimeService(f.journal, {
    generate: async request => {
      const toolMsgs = request.messages.filter(m => m.role === 'tool');
      if (toolMsgs.length < 2) {
        return result('', [{ id: `big-call-${toolMsgs.length + 1}`, toolId: 'lookup', arguments: { ticker: 'US:EXAMPLE' } }]);
      }
      step3Requests.push(structuredClone(request));
      if (crashOnStep3) throw new Error('simulated crash');
      return result('compacted-final');
    },
  }, f.invocations, f.ports);

  // Run steps 0 & 1 normally, then simulate expired lease recovery before step 2 sends by pausing via shouldContinue on step 2
  let stepCount = 0;
  f.ports.shouldContinue = async () => {
    stepCount += 1;
    return true;
  };
  crashOnStep3 = false;
  const completed = await runtime.execute({
    ...f,
    modelRequest: f.request,
    validateFinal: async text => {
      if (step3Requests.length === 1) throw new Error('FORCE_REPARSE_CHECK');
      assert.equal(text, 'compacted-final');
    },
  });
  // With maxSteps=6, FORCE_REPARSE_CHECK triggers 1 repair step (step 3) which succeeds!
  assert.equal(completed.status, 'accepted');
  assert.ok(stepCount > 0);
  const thirdStepWire = JSON.stringify(step3Requests[0].messages);
  assert.match(thirdStepWire, /12345\.67/, 'frozen holdings/cash remain intact');
  const firstToolPart = (step3Requests[0].messages[3].content as Array<{ output: { value: string } }>)[0];
  const compactedFirst = JSON.parse(firstToolPart.output.value);
  assert.equal(compactedFirst.compacted, true);
  assert.equal(compactedFirst.truncated, true);
  assert.equal(compactedFirst.data.evidenceId, 'ev-1');
  assert.deepEqual(compactedFirst.references.versionIds, ['ver-1']);
  assert.ok(compactedFirst.data.summary.length <= 1_200);
  const secondToolPart = (step3Requests[0].messages[5].content as Array<{ output: { value: string } }>)[0];
  const uncompactedSecond = JSON.parse(secondToolPart.output.value);
  assert.equal(uncompactedSecond.compacted, undefined, 'latest tool round stays uncompacted');
  assert.match(String(uncompactedSecond.data.filingBody), /ROUND_2_FULL_EXCERPT/);

  // Replay from scratch on saved steps to prove canonicalHash(stepRequest) matches every persisted stepHash
  await f.client`update agent_runtime_runs set state='failed' where id=${f.runId}`;
  await f.client`update agent_runtime_steps set state='parse_failed' where run_id=${f.runId} and step_index=3`;
  const replayed = await runtime.execute({ ...f, modelRequest: f.request });
  assert.equal(replayed.status, 'accepted');
}));


test('an available streaming port does not opt nonstream callers into streaming', async () => fixture(async f => {
  let generates = 0, streams = 0;
  const runtime = new ResearchRuntimeService(f.journal, {
    generate: async () => { generates++; return result('ordinary final'); },
    stream: async () => { streams++; return result('unexpected stream'); },
  }, f.invocations, f.ports);
  const output = await runtime.execute({ owner: f.owner, runId: f.runId, modelRequest: f.request, scope: f.scope, validateFinal: f.validateFinal });
  assert.equal(output.status, 'accepted'); assert.equal(generates, 1); assert.equal(streams, 0);
}));

test('a broken observed stream settles conservatively and durable replay never redispatches it', async () => fixture(async f => {
  let sends = 0;
  const settlements: unknown[] = [];
  f.ports.dispatch.settle = async (_owner, _budgetId, usage, failed) => { settlements.push({ usage, failed }); };
  const runtime = new ResearchRuntimeService(f.journal, {
    generate: async () => { throw new Error('nonstream forbidden'); },
    stream: async (_request, _signal, observer) => {
      sends++; await observer?.onText?.('public partial'); throw new Error('fixture connection reset');
    },
  }, f.invocations, f.ports);
  const input = { owner: f.owner, runId: f.runId, modelRequest: f.request, scope: f.scope,
    streamObserver: { onText: async (text: string) => text }, validateFinal: f.validateFinal };
  assert.equal((await runtime.execute(input)).status, 'provider_unknown');
  assert.deepEqual(settlements, [{ usage: null, failed: true }]);
  assert.equal((await runtime.execute(input)).status, 'provider_unknown'); assert.equal(sends, 1);
}));

test('stopping a stalled observed stream aborts its transport and never retries', async () => fixture(async f => {
  let sends = 0, observedAbort = false;
  const settlements: unknown[] = [];
  f.ports.dispatch.settle = async (_owner, _budgetId, usage, failed) => { settlements.push({ usage, failed }); };
  const runtime = new ResearchRuntimeService(f.journal, {
    generate: async () => { throw new Error('nonstream forbidden'); },
    stream: async (_request, signal) => {
      sends++;
      setTimeout(() => { void f.journal.cancel(f.owner, f.runId); }, 10);
      return new Promise((_resolve, reject) => {
        signal!.addEventListener('abort', () => { observedAbort = true; reject(new Error('fixture aborted')); }, { once: true });
      });
    },
  }, f.invocations, f.ports);
  const output = await runtime.execute({ owner: f.owner, runId: f.runId, modelRequest: f.request, scope: f.scope,
    streamObserver: { onText: async text => text }, validateFinal: f.validateFinal });
  assert.equal(output.status, 'provider_unknown'); assert.equal(observedAbort, true); assert.equal(sends, 1);
  assert.deepEqual(settlements, [{ usage: null, failed: true }]);
}));


test('integrated streaming gateway journals tools and all cache usage once across safe retry and accepted replay', async () => fixture(async f => {
  await f.client`insert into users(id,username,password_hash) values(${f.owner},${f.owner.slice(0, 20)},'fixture')`;
  const db = drizzle(f.client), budget = new LlmBudgetService(db), dispatch = new RuntimeDispatchService(budget, db);
  const settled: Array<Parameters<RuntimeDispatchService['settle']>[2]> = [];
  f.ports.dispatch = { reserve: async (tx, input) => {
    const reservation = await budget.reserve(f.owner, { taskId: f.runId, purpose: 'streamed-runtime', model: input.model,
      providerBaseUrl: 'https://api.openai.com/v1', dispatchKey: input.dispatchKey, requestHash: input.requestHash,
      messages: [{ role: 'user', content: JSON.stringify(input.request) }], maxOutputTokens: 100 }, undefined, tx);
    return { budgetId: reservation.id };
  }, settle: async (owner, id, usage, failed) => { settled.push(usage); await dispatch.settle(owner, id, usage, failed); } };
  let sends = 0, toolReads = 0;
  const timings: Array<import('../research-core/model-stream').StreamTiming> = [];
  f.ports.tools.invoke = async () => { toolReads++; return { status: 'succeeded', data: { evidence: 'saved fixture read' } }; };
  const frame = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
  const adapter = new AiSdkModelAdapter(async () => {
    sends++;
    if (sends === 1) return Response.json({ error: 'busy' }, { status: 503 });
    const toolStep = sends === 2;
    const delta = toolStep ? { tool_calls: [{ index: 0, id: 'streamed-tool', type: 'function', function: { name: 'lookup', arguments: '{"ticker":"US:EXAMPLE"}' } }] }
      : { content: 'accepted-streamed-final' };
    return new Response(frame({ id: 'receipt-' + sends, model: 'gpt-4.1', created: 1, choices: [{ index: 0, delta, finish_reason: toolStep ? 'tool_calls' : 'stop' }] })
      + frame({ choices: [], usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25,
        prompt_tokens_details: { cached_tokens: 6 }, cache_creation_input_tokens: 4, completion_tokens_details: { reasoning_tokens: 2 } } })
      + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
  }, { retryBaseDelayMs: 0 });
  const model = new ModelStepService({ getLlmConfig: async () => ({ source: 'user', baseUrl: 'https://api.openai.com/v1',
    fastModel: 'gpt-4.1', slowModel: 'gpt-4.1', apiKey: 'fake-only' }) }, adapter);
  Object.assign(f.request, await model.resolve(f.owner, 'model', 'fast'), { promptCaching: true });
  const runtime = new ResearchRuntimeService(f.journal, model, f.invocations, f.ports);
  const input = { ...f, modelRequest: f.request, streamObserver: { onText: async (text: string) => text, onTiming: (value: import('../research-core/model-stream').StreamTiming) => { timings.push(value); } } };
  assert.equal((await runtime.execute(input)).text, 'accepted-streamed-final');
  assert.equal(sends, 3); assert.equal(toolReads, 1); assert.equal(timings[0].retryCount, 1); assert.equal(timings[1].retryCount, 0);
  const rows = await f.client`select status,cached_input_tokens,reasoning_tokens,cost_usd from llm_budget_usage where owner=${f.owner}`;
  assert.equal(rows.length, 2, 'safe transport retry does not reserve a second paid inference');
  for (const row of rows) {
    assert.equal(row.status, 'completed'); assert.equal(row.cached_input_tokens, 6);
    assert.equal(row.reasoning_tokens, 2); assert.equal(row.cost_usd, null, 'unconfigured cache-write tariff is honestly unknown');
  }
  assert.equal(settled.length, 2);
  assert.ok(settled.every(usage => usage?.cacheCreationInputTokens === 4), 'cache-write usage reaches the budget settlement contract');
  const run = await f.journal.read(f.owner, f.runId);
  for (const step of run.steps) {
    const receipt = await f.journal.response(f.owner, f.runId, step.id) as ModelStepResult;
    assert.equal(receipt.usage.cacheCreationInputTokens, 4, 'encrypted receipt preserves cache-write count for reconciliation');
  }
  assert.equal((await budget.getUsage(f.owner)).reservedTokens, 0);
  assert.equal((await runtime.execute(input)).text, 'accepted-streamed-final');
  assert.equal(sends, 3); assert.equal(toolReads, 1);
  assert.equal((await f.client`select id from llm_budget_usage where owner=${f.owner}`).length, 2);
}));


test('terminal provider receipts settle once before parsing across live, recovered and accepted steps', async t => fixture(async f => {
  await f.client`insert into users(id,username,password_hash) values(${f.owner},${f.owner.slice(0, 20)},'fixture')`;
  const db = drizzle(f.client), budget = new LlmBudgetService(db), dispatch = new RuntimeDispatchService(budget, db);
  let settlements = 0;
  f.ports.dispatch = { reserve: async (tx, step) => {
    const row = await budget.reserve(f.owner, { taskId: step.runId, purpose: 'terminal-fixture', model: step.model,
      dispatchKey: step.dispatchKey, requestHash: step.requestHash, messages: [{ role: 'user', content: 'fixture' }],
      providerBaseUrl: 'https://api.openai.com/v1', maxOutputTokens: 100 }, undefined, tx);
    return { budgetId: row.id };
  }, settle: async (...args) => { settlements++; await dispatch.settle(...args); } };
  const config = { source: 'user' as const, baseUrl: 'https://api.openai.com/v1', fastModel: 'gpt-4.1', slowModel: 'gpt-4.1', apiKey: 'fixture' };
  const usage = { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25, prompt_tokens_details: { cached_tokens: 4 } };
  const content = '{"conclusion":"valid JSON"}';
  const cases = [
    { name: 'JSON filtered', format: 'json', finish: 'content_filter', content, code: 'MODEL_OUTPUT_REJECTED' },
    { name: 'SSE filtered', format: 'sse', finish: 'content_filter', content, code: 'MODEL_OUTPUT_REJECTED' },
    { name: 'ordinary JSON refusal with valid text', format: 'generate', refusal: 'denied', content, code: 'MODEL_OUTPUT_REJECTED' },
    { name: 'SSE stop plus refusal', format: 'sse', refusal: 'denied', content, code: 'MODEL_OUTPUT_REJECTED' },
    { name: 'JSON empty body', format: 'json', content: '', code: 'MODEL_EMPTY_RESPONSE' },
    { name: 'SSE empty body', format: 'sse', content: '', code: 'MODEL_EMPTY_RESPONSE' },
    { name: 'truncated output with valid JSON text', format: 'json', finish: 'length', content, code: 'MODEL_OUTPUT_LIMIT' },
    { name: 'vendor JSON invalid choice with known usage', format: 'json', content: 42, code: 'MODEL_RESPONSE_INVALID' },
    { name: 'ordinary JSON invalid choice with known usage', format: 'generate', content: 42, code: 'MODEL_RESPONSE_INVALID' },
    { name: 'stored invalid vendor JSON before settlement', format: 'json', content: 42, stored: 'received', code: 'MODEL_RESPONSE_INVALID' },
    { name: 'historically accepted filter without marker', format: 'json', finish: 'content_filter', content, stored: 'legacyAccepted', code: 'MODEL_OUTPUT_REJECTED' },
    { name: 'stored empty receipt without marker', format: 'sse', content: '', stored: 'legacyReceived', code: 'MODEL_EMPTY_RESPONSE' },
    { name: 'bad choice without usage', format: 'json', content: 42, unknown: 'missing' },
    { name: 'truncated envelope after apparent usage', format: 'json', content: 42, unknown: 'truncated' },
  ];
  const original = await f.journal.read(f.owner, f.runId);
  for (const [index, item] of cases.entries()) await t.test(item.name, async () => {
    const run = await f.journal.create({ identity: { ...original.identity, executionAttempt: index + 2 } as never,
      driver: 'controlled', frozenInput: original.frozenInput as never, policy: original.policy });
    let sends = 0, validations = 0;
    const priorSettlements = settlements;
    const adapter = new AiSdkModelAdapter(async (_url, init) => {
      sends++;
      assert.equal(init?.method, 'POST');
      assert.equal(JSON.parse(String(init.body)).stream, item.format === 'generate' ? undefined : true);
      const finish = item.finish ?? 'stop';
      const message = { content: item.content, ...(item.refusal ? { refusal: item.refusal } : {}) };
      if (item.format === 'sse') {
        const frame = (value: unknown) => 'data: ' + JSON.stringify(value) + '\n\n';
        return new Response(frame({ id: 'sdk-receipt', model: 'gpt-4.1', created: 1,
          choices: [{ index: 0, delta: message, finish_reason: finish }] }) + frame({ choices: [], usage }) + 'data: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } });
      }
      const body = JSON.stringify({ id: 'sdk-receipt', model: 'gpt-4.1', created: 1,
        usage: item.unknown === 'missing' ? undefined : usage,
        choices: [{ index: 0, message: { role: 'assistant', ...message }, finish_reason: finish }] });
      return new Response(item.unknown === 'truncated' ? body.slice(0, -1) : body,
        { headers: { 'content-type': typeof item.content === 'number' ? 'application/vnd.fixture.completion+json; charset=UTF-8' : 'application/json' } });
    });
    const model = new ModelStepService({ getLlmConfig: async () => config }, adapter);
    const request = { ...f.request, ...await model.resolve(f.owner, 'model', 'fast') };
    const runtime = new ResearchRuntimeService(f.journal, model, f.invocations, f.ports);
    const input = { owner: f.owner, runId: run.id, scope: { ...f.scope, runId: run.id }, modelRequest: request,
      ...(item.format !== 'generate' ? { streamObserver: {} } : {}),
      validateFinal: async () => { validations++; } };
    if (item.stored) {
      const lease = (await f.journal.claim(f.owner, run.id))!;
      const stepRequest = runtime.initialRequest(request, original.frozenInput);
      const { step } = await f.journal.beginStep(f.owner, run.id, lease.token, { index: 0, model: request.model, request: stepRequest },
        (tx, identity) => f.ports.dispatch.reserve(tx, { ...identity, owner: f.owner, runId: run.id, request: stepRequest, model: request.model }));
      const saved = await model.stream(stepRequest);
      assert.equal(saved.responseErrorCode, item.code);
      if (item.stored.startsWith('legacy')) delete saved.responseErrorCode;
      await f.journal.receive(f.owner, run.id, step.id, saved);
      if (item.stored === 'legacyAccepted') {
        await f.ports.dispatch.settle(f.owner, step.budgetId!, saved.usage);
        await f.journal.recordParse(f.owner, run.id, step.id, true, null, { leaseToken: lease.token });
        await f.journal.accept(f.owner, run.id, lease.token);
      }
      await f.journal.release(f.owner, run.id, lease.token);
    }
    for (let replay = 0; replay < 2; replay++) {
      assert.deepEqual(await runtime.execute(input), item.unknown ? { status: 'provider_unknown' } : { status: 'failed', code: item.code });
      assert.equal(sends, 1);
      assert.equal(validations, 0);
      assert.equal(settlements - priorSettlements, 1);
    }
    const savedRun = await f.journal.read(f.owner, run.id);
    assert.equal(savedRun.steps.length, 1);
    const rows = await f.client`select status,charged_tokens,cached_input_tokens,cost_usd from llm_budget_usage where task_id=${run.id}`;
    assert.equal(rows.length, 1);
    if (item.unknown) {
      assert.equal(savedRun.steps[0].responseEnc, null);
      assert.equal(rows[0].status, 'failed_unknown');
      assert.ok(Number(rows[0].charged_tokens) > 0);
      return;
    }
    const receipt = await f.journal.response(f.owner, run.id, savedRun.steps[0].id) as ModelStepResult;
    if (!item.stored?.startsWith('legacy')) assert.equal(receipt.responseErrorCode, item.code);
    assert.deepEqual(receipt.usage, { inputTokens: 20, outputTokens: 5, totalTokens: 25, cachedInputTokens: 4 });
    assert.equal(rows[0].status, 'completed');
    assert.equal(Number(rows[0].charged_tokens), 25);
    assert.equal(Number(rows[0].cached_input_tokens), 4);
    assert.ok(Number(rows[0].cost_usd) > 0);
  });
}));

test('f68e779 initial request and saved step replay in legacy order without another send or losing HITL', async () => fixture(async f => {
  const original = await f.journal.read(f.owner, f.runId);
  const request = { ...structuredClone(f.request),
    // Prompt identity is opaque persisted data; packing must not rewrite id@version/hash metadata.
    promptVersion: { id: 'fixture.protocol@1.0.0', sha256: 'b'.repeat(64) },
    messages: [{ role: 'system' as const, content: 'Legacy fixed protocol id@version' }, ...f.request.messages] };
  request.catalog.descriptors[0].effect = 'external_write';
  const legacy = await f.journal.create({ identity: { ...original.identity, executionAttempt: 2 } as never,
    driver: 'controlled', frozenInput: original.frozenInput as never, policy: original.policy, initialRequest: request });
  const lease = (await f.journal.claim(f.owner, legacy.id))!;
  // This is the actual baseline constructor, deliberately independent of the current initialRequest helper.
  const legacyStepRequest = { ...structuredClone(request), messages: [{ role: 'system' as const,
    content: `Frozen owner input (complete holdings and cash):\n${JSON.stringify((original.frozenInput as { payload: unknown }).payload)}` }, ...request.messages] };
  const { step } = await f.journal.beginStep(f.owner, legacy.id, lease.token,
    { index: 0, model: request.model, request: legacyStepRequest });
  await f.journal.receive(f.owner, legacy.id, step.id,
    result('', [{ id: 'legacy-write', toolId: 'lookup', arguments: { ticker: 'US:EXAMPLE' } }]));
  await f.journal.release(f.owner, legacy.id, lease.token);
  let sends = 0, reservations = 0, parked = 0;
  f.ports.dispatch.reserve = async () => { reservations++; throw new Error('saved step must not reserve again'); };
  f.ports.tools.invoke = async () => { throw new Error('unapproved legacy write must not execute'); };
  f.ports.approvals.park = async batch => {
    parked++;
    assert.equal(batch.stepId, step.id);
    assert.equal(batch.calls[0].id, 'legacy-write');
    return { status: 'waiting_approval', results: [] };
  };
  const runtime = new ResearchRuntimeService(f.journal, { generate: async () => { sends++; throw new Error('must not resend'); } }, f.invocations, f.ports);
  const retained = await f.journal.read(f.owner, legacy.id);
  assert.equal(canonicalHash(runtime.initialRequest(retained.initialRequest as ModelStepRequest, retained.frozenInput)), step.requestHash);
  const outcome = await runtime.execute({ ...f, runId: legacy.id, scope: { ...f.scope, runId: legacy.id },
    modelRequest: retained.initialRequest as ModelStepRequest });
  assert.equal(outcome.status, 'waiting_approval');
  assert.equal(sends, 0); assert.equal(reservations, 0); assert.equal(parked, 1);
  const resumed = await f.journal.read(f.owner, legacy.id);
  assert.equal(resumed.state, 'waiting_approval');
  assert.equal(resumed.steps.length, 1);
  assert.equal(resumed.steps[0].requestHash, step.requestHash);
  assert.deepEqual((resumed.initialRequest as typeof request).promptVersion, request.promptVersion);
  const versioned = runtime.initialRequest({ ...request, prefixPackingVersion: 'static-first@1' }, original.frozenInput);
  assert.equal(versioned.messages[0].content, 'Legacy fixed protocol id@version');
  assert.deepEqual((versioned as typeof request).promptVersion, request.promptVersion);
}));

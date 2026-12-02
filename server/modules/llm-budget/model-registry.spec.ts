import { AiSdkModelAdapter } from '../research-core/ai-sdk-model.adapter';
import type { ModelStepRequest } from '../research-core/model-step.interface';
import { jsonChatMessages } from '../research-core/llm.service';
import { modelStepBudgetMessages } from '../research-core/model-step.messages';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getEncoding } from 'js-tiktoken';
import { resolveModelCapabilities } from './model-registry';
import { countTextTokens, estimateInputTokens, modelInputBudget, DEFAULT_LLM_BUDGET,
  resolveModelPricing, settleTokenUsage, usageCostUsd } from './llm-budget.rules';
import { stablePromptInput, cacheBreakpointMessages } from './prompt-prefix';
import { teamModelPricing } from '../teams/team-model-pricing';

test('registry matches versioned families and keeps unknown tokenizer and prices honest', () => {
  for (const model of ['gpt-4o-2024-08-06', 'gpt-4.1', 'o3-mini-2025-01-31']) {
    const capability = resolveModelCapabilities(model);
    assert.equal(capability.estimationMode, 'tokenizer');
    assert.equal(capability.supportsJsonSchema, true);
  }
  for (const model of ['claude-sonnet-4', 'deepseek-chat', 'deepseek-reasoner', 'deepseek-v4-flash', 'doubao-lite-4k', 'private-gateway']) {
    assert.equal(resolveModelCapabilities(model).estimationMode, 'heuristic');
  }
  assert.equal(resolveModelCapabilities('private-gateway').pricing, null);
  const copy = resolveModelCapabilities('gpt-4o');
  copy.pricing!.inputUsdPerMillion = 999;
  assert.equal(resolveModelCapabilities('gpt-4o').pricing!.inputUsdPerMillion, 2.5);
});

test('bundled tokenizer matches fixed mixed-language financial corpus without network access', () => {
  const encoding = getEncoding('o200k_base');
  const corpus = [
    '2025年营收同比增长12.6%，自由现金流为人民币380万元；Revenue USD 51.2m, gross margin 43%.',
    '现金及现金等价物 $1,234,567.89；净负债/EBITDA=2.4x。风险：不得突破20%仓位上限。',
    'GAAP earnings exclude non-recurring restructuring charges. 同期汇率为7.1234 CNY/USD。',
  ];
  for (const text of corpus) assert.equal(countTextTokens(text, 'gpt-4o'), encoding.encode(text).length);
  assert.equal(countTextTokens('<|endoftext|>', 'gpt-4o'), encoding.encode('<|endoftext|>', [], []).length);
  const messages = [{ role: 'user', content: corpus.join('\n').repeat(30) }];
  const expected = encoding.encode(messages[0].content).length + 7;
  assert.ok(Math.abs(estimateInputTokens(messages, 'gpt-4o') - expected) / expected < 0.1);
  assert.ok(estimateInputTokens(messages, 'gpt-4o') < Buffer.byteLength(JSON.stringify(messages)) / 2);
});

test('context respects both model window and user limits, including disabled billing limits', () => {
  assert.equal(modelInputBudget('gpt-4o', DEFAULT_LLM_BUDGET), 6000);
  assert.equal(modelInputBudget('gpt-4o', DEFAULT_LLM_BUDGET, 1800, 4), 5000,
    'four planned calls retain their output reservations inside the task allowance');
  assert.equal(modelInputBudget('gpt-4o', { ...DEFAULT_LLM_BUDGET, perTaskTokenLimit: 36000, maxInputTokens: 10000 }, 1000, 4), 8000);
  const disabled = { ...DEFAULT_LLM_BUDGET, enabled: false };
  assert.equal(modelInputBudget('gpt-4o', disabled), 128_000 - 16_384 - 32);
  assert.ok(modelInputBudget('doubao-lite-4k', disabled) < 4096);
});

test('cache and reasoning accounting supports OpenAI and Anthropic without double charging', () => {
  const reservation = { inputTokens: 1000, maxOutputTokens: 100, reservedTokens: 1100 };
  const usage = settleTokenUsage(reservation, { prompt_tokens: 1000, completion_tokens: 100,
    prompt_tokens_details: { cached_tokens: 800 }, completion_tokens_details: { reasoning_tokens: 30 } });
  assert.equal(usage.cachedInputTokens, 800);
  assert.equal(usage.reasoningTokens, 30);
  assert.equal(usage.chargedTokens, 1100);
  assert.equal(usageCostUsd(usage, resolveModelPricing('gpt-4o', DEFAULT_LLM_BUDGET)), '0.00250000');
  const anthropic = settleTokenUsage(reservation, { input_tokens: 200, cache_read_input_tokens: 800, output_tokens: 100 });
  assert.equal(anthropic.inputTokens, 1000);
  assert.equal(anthropic.cachedInputTokens, 800);
  const writes = settleTokenUsage(reservation, { input_tokens: 200, cache_creation_input_tokens: 800, output_tokens: 100 });
  assert.equal(writes.inputTokens, 1000);
  assert.equal(usageCostUsd(writes, resolveModelPricing('claude-3-5-haiku-20241022', DEFAULT_LLM_BUDGET)), null);
  const bad = settleTokenUsage(reservation, { prompt_tokens: 100, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 101 } });
  assert.equal(bad.known, false);
  assert.equal(bad.chargedTokens, 1100);
  const rates = resolveModelPricing('gpt-4o', { inputUsdPerMillion: 0, outputUsdPerMillion: 2 });
  assert.equal(rates!.cachedInputUsdPerMillion, 0);
  assert.equal(usageCostUsd(usage, rates), '0.00020000');
});

test('stable snapshots lead task IDs and explicit cache breakpoints preserve all content', () => {
  const one = stablePromptInput({ task: { id: '1' }, evidence: ['frozen'], steering: ['now'], member: 'role' });
  const two = stablePromptInput({ task: { id: '2' }, evidence: ['frozen'], steering: ['later'], member: 'role' });
  assert.equal(JSON.stringify(one).split(',"task"')[0], JSON.stringify(two).split(',"task"')[0]);
  assert.deepEqual(Object.keys(one), ['member', 'evidence', 'task', 'steering']);
  const messages = [{ role: 'system', content: 'protocol' }, { role: 'system', content: 'frozen' }, { role: 'user', content: 'goal' }];
  assert.deepEqual(cacheBreakpointMessages(messages, false), messages);
  assert.deepEqual(cacheBreakpointMessages(messages, true)[1].content,
    [{ type: 'text', text: 'frozen', cache_control: { type: 'ephemeral' } }]);
});

test('team monetary authorization accepts registry prices and refuses unknown models', () => {
  const role = (model: string) => ({ executor: { executionMode: 'model', model, connectionId: 'fixture', settings: {} } });
  assert.ok(teamModelPricing([role('gpt-4o')] as never));
  assert.equal(teamModelPricing([role('custom')] as never), null);
  assert.deepEqual(teamModelPricing([role('custom')] as never, { inputUsdPerMillion: '0', outputUsdPerMillion: '1' }),
    { inputUsdPerMillion: '0', outputUsdPerMillion: '1' });
});


test('tariffs never match misleading prefixes, private gateways or a different provider', () => {
  for (const model of ['gpt-4o-mini-custom', 'gpt-4o-private', 'gpt-4.1-mini-proxy',
    'gpt-4.1-nano-2099-01-01', 'claude-haiku-custom', 'claude-opus-custom', 'doubao-pro-32k', 'deepseek-v4-flash']) {
    assert.equal(resolveModelCapabilities(model).pricing, null, model);
  }
  assert.equal(resolveModelCapabilities('gpt-4o-mini').pricing!.inputUsdPerMillion, 0.15);
  assert.equal(resolveModelCapabilities('gpt-4.1-mini').pricing!.inputUsdPerMillion, 0.4);
  assert.equal(resolveModelCapabilities('gpt-4.1-nano').pricing!.inputUsdPerMillion, 0.1);
  assert.equal(resolveModelCapabilities('claude-3-5-haiku-20241022').pricing!.inputUsdPerMillion, 0.8);
  assert.equal(resolveModelCapabilities('claude-opus-4-20250514').pricing!.inputUsdPerMillion, 15);
  for (const url of ['https://private.example/v1', 'https://api.openai.com.evil.example',
    'http://api.openai.com/v1', 'https://api.deepseek.com/v1', 'https://api.openai.com:8443/v1']) {
    assert.equal(resolveModelPricing('gpt-4o', DEFAULT_LLM_BUDGET, url), null);
  }
  assert.equal(resolveModelPricing('gpt-4o', DEFAULT_LLM_BUDGET, 'https://api.openai.com/v1')!.inputUsdPerMillion, 2.5);
  assert.equal(resolveModelPricing('gpt-4o', { inputUsdPerMillion: 0, outputUsdPerMillion: 3 }, 'https://private.example/v1')!.inputUsdPerMillion, 0);
  assert.equal(resolveModelPricing('gpt-4o', { inputUsdPerMillion: 2, outputUsdPerMillion: null }, 'https://private.example/v1'), null);
});


test('actual SDK request carries only the explicit compatible cache hint and parses cached usage', async () => {
  const bodies: Array<{ messages: Array<{ role: string; content: string; cache_control?: unknown }> }> = [];
  const adapter = new AiSdkModelAdapter(async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    return Response.json({ id: 'receipt', model: 'claude-3-5-haiku-20241022', created: 1,
      choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'done' } }],
      usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110,
        prompt_tokens_details: { cached_tokens: 80 }, completion_tokens_details: { reasoning_tokens: 2 } } });
  });
  const request: ModelStepRequest = { owner: 'owner', connectionId: 'connection', connectionRevision: 1,
    model: 'claude-3-5-haiku-20241022', promptCaching: true,
    messages: [{ role: 'system', content: 'static role' }, { role: 'system', content: 'frozen evidence' }, { role: 'user', content: 'dynamic task' }],
    catalog: { catalogVersionId: 'empty', schemaHash: 'empty', aliases: {}, descriptors: [], connectionRevisions: {} } };
  const result = await adapter.generate(request, { baseUrl: 'https://offline.example/v1', apiKey: 'fixture' });
  assert.deepEqual(bodies[0].messages[1].cache_control, { type: 'ephemeral' });
  assert.equal(bodies[0].messages[0].cache_control, undefined);
  assert.equal(result.usage!.cachedInputTokens, 80);
  assert.equal(result.usage!.reasoningTokens, 2);
  assert.deepEqual(modelStepBudgetMessages(request), request.messages);
  await adapter.generate({ ...request, promptCaching: false }, { baseUrl: 'https://offline.example/v1', apiKey: 'fixture' });
  assert.equal(bodies[1].messages[1].cache_control, undefined);
  const json = jsonChatMessages([{ role: 'user', content: 'goal' }, { role: 'system', content: 'fixed role' }]);
  assert.equal(json[0].role, 'system');
  assert.match(json[0].content, /fixed role/u);
  assert.equal(json.at(-1)!.content, 'goal');
});

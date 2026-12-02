/**
 * llm-budget.rules.ts — LLM 预算的纯规则函数：默认预算、设置校验、token 估算与用量结算。
 *
 * 职责边界：
 *  - normalizeBudgetSettings：整体替换式校验预算设置（未知字段/越界/不一致直接拒绝）。
 *  - estimateInputTokens：按模型离线 BPE 分词；未知模型保守估算输入 token。
 *  - settleTokenUsage：按 provider 回报结算真实用量，无效回报回退为预留估算。
 *  - BudgetExceededException：限额被超出时的 HTTP 429 异常（reason/taskId 随响应返回）。
 * 上下游：
 *  - 上游：LlmBudgetService、LlmService（估算与结算）、council.context（estimateInputTokens 预算闸门）。
 *  - 下游：无（仅依赖 @nestjs/common 与共享类型）。
 * 关键约定：
 *  - 限额必须满足 input+output ≤ perTask ≤ daily ≤ monthly，且 maxCallsPerTask ≤ dailyCallLimit。
 *  - 有效用量回报：prompt_tokens>0、completion_tokens≥0，且 total ≥ prompt+completion；超出部分按输出计费。
 */
import { BadRequestException, HttpException, HttpStatus } from '@nestjs/common';
import { getEncoding } from 'js-tiktoken';
import { resolveModelCapabilities } from './model-registry';
import type { ModelPricing } from '../../../shared/model-registry.interface';
import type { LlmBudgetSettings } from '@shared/council.interface';

/** 默认预算：日 6 万 / 月 60 万 / 单任务 2.4 万 token；输入 ≤6000、输出 ≤1000；单任务 ≤8 次、日 ≤30 次。 */
export const DEFAULT_LLM_BUDGET: Readonly<LlmBudgetSettings> = Object.freeze({
  enabled: true,
  dailyTokenLimit: 60_000,
  monthlyTokenLimit: 600_000,
  perTaskTokenLimit: 24_000,
  maxInputTokens: 6_000,
  maxOutputTokens: 1_000,
  maxCallsPerTask: 8,
  dailyCallLimit: 30,
  inputUsdPerMillion: null,
  outputUsdPerMillion: null,
});

/** 限额被超出的原因：input_tokens / daily_tokens / monthly_tokens / task_tokens / daily_calls / task_calls。 */
export type BudgetReason =
  'input_tokens' | 'daily_tokens' | 'monthly_tokens' | 'task_tokens' | 'daily_calls' | 'task_calls';

/** 限额异常：HTTP 429，响应体携带 code/reason/taskId 与用户可读文案。 */
export class BudgetExceededException extends HttpException {
  readonly code = 'LLM_BUDGET_EXCEEDED';
  constructor(
    readonly reason: BudgetReason,
    readonly taskId?: string,
  ) {
    super(
      {
        code: 'LLM_BUDGET_EXCEEDED',
        reason,
        taskId,
        message: `LLM budget limit reached: ${reason}. Review the budget before retrying.`,
      },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
}

/** 一条对话消息（role 仅允许 system/user/assistant）。 */
export interface BudgetMessage {
  role: string;
  content: string;
}
/** 预留时的 token 计数：估算输入、输出上限与预留总量。 */
export interface TokenReservation {
  inputTokens: number;
  maxOutputTokens: number;
  reservedTokens: number;
}
/** 结算结果：真实/估算用量与 known 标记（false 表示按预留估算）。 */
export interface SettledTokenUsage {
  inputTokens: number;
  outputTokens: number;
  chargedTokens: number;
  known: boolean;
  cachedInputTokens?: number;
  reasoningTokens?: number;
  cacheCreationInputTokens?: number;
}

/** 采用整体替换式校验，避免把拼错的限额字段当作未使用属性默默接受。 */
export function normalizeBudgetSettings(value: unknown): LlmBudgetSettings {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new BadRequestException('Budget settings must be an object');
  }
  const input = value as Record<string, unknown>;
  const keys = Object.keys(DEFAULT_LLM_BUDGET);
  if (Object.keys(input).some((key) => !keys.includes(key))) {
    throw new BadRequestException('Unknown budget setting');
  }
  const integer = (key: string, maximum: number): number => {
    const number = input[key];
    if (
      typeof number !== 'number' ||
      !Number.isSafeInteger(number) ||
      number < 1 ||
      number > maximum
    ) {
      throw new BadRequestException(`${key} must be an integer from 1 to ${maximum}`);
    }
    return number;
  };
  const rate = (key: string): number | null => {
    const number = input[key];
    if (number === null) return null;
    if (typeof number !== 'number' || !Number.isFinite(number) || number < 0 || number > 100_000) {
      throw new BadRequestException(`${key} must be null or a nonnegative rate up to 100000`);
    }
    return number;
  };
  const result: LlmBudgetSettings = {
    enabled: input.enabled === undefined ? true : (input.enabled as boolean),
    dailyTokenLimit: integer('dailyTokenLimit', 1_000_000_000),
    monthlyTokenLimit: integer('monthlyTokenLimit', 1_000_000_000),
    perTaskTokenLimit: integer('perTaskTokenLimit', 1_000_000_000),
    maxInputTokens: integer('maxInputTokens', 1_000_000),
    maxOutputTokens: integer('maxOutputTokens', 1_000_000),
    maxCallsPerTask: integer('maxCallsPerTask', 10_000),
    dailyCallLimit: integer('dailyCallLimit', 100_000),
    inputUsdPerMillion: rate('inputUsdPerMillion'),
    outputUsdPerMillion: rate('outputUsdPerMillion'),
  };
  if (typeof result.enabled !== 'boolean')
    throw new BadRequestException('Budget enabled must be a boolean');
  // 一致性校验：input+output ≤ 任务 ≤ 日 ≤ 月，且任务调用数 ≤ 日调用数。
  if (
    result.perTaskTokenLimit > result.dailyTokenLimit ||
    result.dailyTokenLimit > result.monthlyTokenLimit ||
    result.maxInputTokens + result.maxOutputTokens > result.perTaskTokenLimit ||
    result.maxCallsPerTask > result.dailyCallLimit
  ) {
    throw new BadRequestException(
      'Budget limits must fit: input + output <= task <= day <= month and task calls <= day calls',
    );
  }
  return result;
}

/** 对未知的 provider 分词器，按 UTF-8 字节数做保守估算（+32 基数、每条消息 +16）。 */
export function estimateInputTokens(messages: readonly BudgetMessage[], model = ''): number {
  if (
    !Array.isArray(messages) ||
    !messages.length ||
    messages.some(
      (message) =>
        !message ||
        !['system', 'user', 'assistant'].includes(message.role) ||
        typeof message.content !== 'string',
    )
  ) {
    throw new BadRequestException('Invalid chat messages');
  }
  if (resolveModelCapabilities(model).estimationMode === 'heuristic') {
    return Buffer.byteLength(JSON.stringify(messages), 'utf8') + 32 + messages.length * 16;
  }
  return 3 + messages.reduce((total, message) => total + 3
    + countTextTokens(message.role, model) + countTextTokens(message.content, model), 0);
}

/** 按 provider 回报结算用量；回报无效（缺失/为 0/自相矛盾）时回退为预留估算（known=false）。 */
export function settleTokenUsage(reservation: TokenReservation, usage: unknown): SettledTokenUsage {
  const unknownUsage: SettledTokenUsage = {
    inputTokens: reservation.inputTokens,
    outputTokens: reservation.maxOutputTokens,
    chargedTokens: reservation.reservedTokens,
    known: false,
  };
  if (!usage || typeof usage !== 'object') return unknownUsage;
  const data = { ...usage } as Record<string, unknown>;
  // Anthropic input_tokens excludes cache reads and cache writes; OpenAI includes them.
  if (data.prompt_tokens === undefined && typeof data.input_tokens === 'number') {
    data.prompt_tokens = data.input_tokens + (typeof data.cache_read_input_tokens === 'number' ? data.cache_read_input_tokens : 0)
      + (typeof data.cache_creation_input_tokens === 'number' ? data.cache_creation_input_tokens : 0);
    data.completion_tokens = data.output_tokens;
  }
  const valid = (value: unknown): value is number =>
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= 1_000_000_000;
  // 非空请求必然消耗 prompt token。兼容的 provider 在无法核算用量时可能返回 0 占位；
  // 那不代表本次调用免费。
  if (!valid(data.prompt_tokens) || data.prompt_tokens === 0 || !valid(data.completion_tokens))
    return unknownUsage;
  const sum = data.prompt_tokens + data.completion_tokens;
  if (
    sum > 1_000_000_000 ||
    (data.total_tokens !== undefined && (!valid(data.total_tokens) || data.total_tokens < sum))
  )
    return unknownUsage;
  const total = data.total_tokens === undefined ? sum : (data.total_tokens as number);
  const promptDetails = data.prompt_tokens_details as { cached_tokens?: unknown } | undefined;
  const completionDetails = data.completion_tokens_details as { reasoning_tokens?: unknown } | undefined;
  const cached = promptDetails?.cached_tokens ?? data.cache_read_input_tokens ?? data.prompt_cache_hit_tokens ?? 0;
  const reasoning = completionDetails?.reasoning_tokens ?? 0;
  const cacheCreation = data.cache_creation_input_tokens ?? 0;
  if (!valid(cacheCreation) || cacheCreation + (valid(cached) ? cached : 0) > data.prompt_tokens) return unknownUsage;
  if (!valid(cached) || cached > data.prompt_tokens || !valid(reasoning) || reasoning > total - data.prompt_tokens) return unknownUsage;
  // total 超出 prompt+completion 的部分（例如推理 token）按输出计费。
  return {
    inputTokens: data.prompt_tokens,
    outputTokens: total - data.prompt_tokens,
    chargedTokens: total,
    ...(promptDetails?.cached_tokens !== undefined || data.cache_read_input_tokens !== undefined || data.prompt_cache_hit_tokens !== undefined ? { cachedInputTokens: cached } : {}),
    ...(completionDetails?.reasoning_tokens !== undefined ? { reasoningTokens: reasoning } : {}),
    ...(data.cache_creation_input_tokens !== undefined ? { cacheCreationInputTokens: cacheCreation } : {}),
    known: true,
  };
}

const encodings = new Map<string, ReturnType<typeof getEncoding>>();
/** Bundled BPE ranks: encoding never downloads data at runtime. */
export function countTextTokens(text: string, model = ''): number {
  const { tokenizer } = resolveModelCapabilities(model);
  if (tokenizer === 'heuristic') return Buffer.byteLength(text, 'utf8');
  let encoding = encodings.get(tokenizer);
  if (!encoding) { encoding = getEncoding(tokenizer); encodings.set(tokenizer, encoding); }
  return encoding.encode(text, [], []).length;
}

/** Disabled billing limits omit a wire cap, so reserve the model's full declared output capacity. */
export function modelOutputReservation(model: string, settings: Pick<LlmBudgetSettings, 'enabled' | 'maxOutputTokens'>,
  requestedOutputTokens?: number): number {
  return settings.enabled ? Math.min(requestedOutputTokens ?? settings.maxOutputTokens, settings.maxOutputTokens)
    : requestedOutputTokens ?? resolveModelCapabilities(model).maxOutputTokens;
}

export function modelInputBudget(model: string, settings: Pick<LlmBudgetSettings,
  'enabled' | 'maxInputTokens' | 'maxOutputTokens'> & Partial<Pick<LlmBudgetSettings, 'perTaskTokenLimit'>>,
  outputTokens?: number, plannedCalls = 1): number {
  const capabilities = resolveModelCapabilities(model);
  const output = modelOutputReservation(model, settings, outputTokens);
  const taskShare = settings.enabled && settings.perTaskTokenLimit !== undefined
    ? Math.floor(settings.perTaskTokenLimit / Math.max(1, Math.floor(plannedCalls))) - output : Infinity;
  return Math.max(0, Math.min(capabilities.contextWindow - output - 32, taskShare,
    settings.enabled ? settings.maxInputTokens : capabilities.contextWindow));
}

export function resolveModelPricing(model: string, settings: Pick<LlmBudgetSettings,
  'inputUsdPerMillion' | 'outputUsdPerMillion'>, providerBaseUrl?: string): ModelPricing | null {
  let trusted = providerBaseUrl === undefined;
  if (providerBaseUrl) {
    try {
      const url = new URL(providerBaseUrl);
      trusted = url.protocol === 'https:' && !url.username && !url.password
        && (url.hostname === 'api.openai.com' && /^(?:gpt-|o[0-9])/u.test(model)
          || url.hostname === 'api.anthropic.com' && model.startsWith('claude-')
          || url.hostname === 'api.deepseek.com' && model.startsWith('deepseek-'))
        && (!url.port || url.port === '443');
    } catch { trusted = false; }
  }
  const defaults = trusted ? resolveModelCapabilities(model).pricing : null;
  const input = settings.inputUsdPerMillion ?? defaults?.inputUsdPerMillion;
  const output = settings.outputUsdPerMillion ?? defaults?.outputUsdPerMillion;
  if (input === undefined || output === undefined) return null;
  return { inputUsdPerMillion: input, outputUsdPerMillion: output,
    cachedInputUsdPerMillion: settings.inputUsdPerMillion !== null ? input
      : defaults?.cachedInputUsdPerMillion ?? input };
}

export function usageCostUsd(usage: SettledTokenUsage, rates: ModelPricing | null): string | null {
  // Cache writes can carry a provider-specific premium absent from this three-rate contract.
  if (!rates || (usage.cacheCreationInputTokens ?? 0) > 0) return null;
  const cached = Math.min(usage.inputTokens, usage.cachedInputTokens ?? 0);
  return (((usage.inputTokens - cached) * rates.inputUsdPerMillion
    + cached * rates.cachedInputUsdPerMillion + usage.outputTokens * rates.outputUsdPerMillion) / 1_000_000).toFixed(8);
}

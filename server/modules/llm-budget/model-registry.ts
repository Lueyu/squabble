import type { ModelCapabilities } from '../../../shared/model-registry.interface';

// Published family defaults are estimates. User rates override them at reservation time.
const entries: Array<{ pattern: RegExp; capabilities: Omit<ModelCapabilities, 'pricing'> }> = [
  { pattern: /^gpt-4o-mini(?:-|$)/u, capabilities: {
    contextWindow: 128_000, maxOutputTokens: 16_384, tokenizer: 'o200k_base', estimationMode: 'tokenizer',
    supportsJsonSchema: true, supportsPromptCaching: true } },
  { pattern: /^gpt-4\.1-mini(?:-|$)/u, capabilities: {
    contextWindow: 1_047_576, maxOutputTokens: 32_768, tokenizer: 'o200k_base', estimationMode: 'tokenizer',
    supportsJsonSchema: true, supportsPromptCaching: true } },
  { pattern: /^gpt-4\.1-nano(?:-|$)/u, capabilities: {
    contextWindow: 1_047_576, maxOutputTokens: 32_768, tokenizer: 'o200k_base', estimationMode: 'tokenizer',
    supportsJsonSchema: true, supportsPromptCaching: true } },
  { pattern: /^gpt-4\.1(?:-|$)/u, capabilities: {
    contextWindow: 1_047_576, maxOutputTokens: 32_768, tokenizer: 'o200k_base', estimationMode: 'tokenizer',
    supportsJsonSchema: true, supportsPromptCaching: true } },
  { pattern: /^gpt-4o(?:-|$)/u, capabilities: {
    contextWindow: 128_000, maxOutputTokens: 16_384, tokenizer: 'o200k_base', estimationMode: 'tokenizer',
    supportsJsonSchema: true, supportsPromptCaching: true } },
  { pattern: /^o3-mini(?:-|$)/u, capabilities: {
    contextWindow: 200_000, maxOutputTokens: 100_000, tokenizer: 'o200k_base', estimationMode: 'tokenizer',
    supportsJsonSchema: true, supportsPromptCaching: true } },
  { pattern: /^claude-/u, capabilities: {
    contextWindow: 200_000, maxOutputTokens: 8192, tokenizer: 'heuristic', estimationMode: 'heuristic',
    supportsJsonSchema: false, supportsPromptCaching: true } },
  { pattern: /^deepseek-(?:chat|reasoner|v4-.+)(?:$)/u, capabilities: {
    contextWindow: 128_000, maxOutputTokens: 8192, tokenizer: 'heuristic', estimationMode: 'heuristic',
    supportsJsonSchema: false, supportsPromptCaching: true } },
  { pattern: /^doubao-/u, capabilities: {
    contextWindow: 4096, maxOutputTokens: 1024, tokenizer: 'heuristic', estimationMode: 'heuristic',
    supportsJsonSchema: false, supportsPromptCaching: false } },
];

export function resolveModelCapabilities(model: string): ModelCapabilities {
  const found = entries.find(entry => entry.pattern.test(model.trim().toLowerCase()));
  const value: Omit<ModelCapabilities, 'pricing'> = found?.capabilities ?? {
    contextWindow: 8192, maxOutputTokens: 4096, tokenizer: 'heuristic', estimationMode: 'heuristic',
    supportsJsonSchema: false, supportsPromptCaching: false,
  };
  return { ...value, pricing: knownModelPricing(model.trim().toLowerCase()) };
}

/** Exact public SKU aliases and pinned releases only. Family prefixes never imply a tariff. */
function knownModelPricing(model: string): ModelCapabilities['pricing'] {
  const skus: Array<[readonly string[], number, number, number]> = [
    [['gpt-4o', 'gpt-4o-2024-08-06', 'gpt-4o-2024-11-20'], 2.5, 1.25, 10],
    [['gpt-4o-mini', 'gpt-4o-mini-2024-07-18'], 0.15, 0.075, 0.6],
    [['gpt-4.1', 'gpt-4.1-2025-04-14'], 2, 0.5, 8],
    [['gpt-4.1-mini', 'gpt-4.1-mini-2025-04-14'], 0.4, 0.1, 1.6],
    [['gpt-4.1-nano', 'gpt-4.1-nano-2025-04-14'], 0.1, 0.025, 0.4],
    [['o3-mini', 'o3-mini-2025-01-31'], 1.1, 0.55, 4.4],
    [['claude-3-5-sonnet-20241022', 'claude-sonnet-4-20250514'], 3, 0.3, 15],
    [['claude-3-5-haiku-20241022'], 0.8, 0.08, 4],
    [['claude-opus-4-20250514'], 15, 1.5, 75],
    [['deepseek-chat', 'deepseek-reasoner'], 0.28, 0.028, 0.42],
  ];
  const sku = skus.find(([names]) => names.includes(model));
  return sku ? { inputUsdPerMillion: sku[1], cachedInputUsdPerMillion: sku[2], outputUsdPerMillion: sku[3] } : null;
}

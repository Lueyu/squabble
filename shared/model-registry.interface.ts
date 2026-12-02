/** Versioned estimates, not provider invoices. Unknown gateways never claim exact tokenization. */
export interface ModelPricing {
  inputUsdPerMillion: number;
  cachedInputUsdPerMillion: number;
  outputUsdPerMillion: number;
}
export interface ModelCapabilities {
  contextWindow: number;
  maxOutputTokens: number;
  tokenizer: 'o200k_base' | 'cl100k_base' | 'heuristic';
  estimationMode: 'tokenizer' | 'heuristic';
  supportsJsonSchema: boolean;
  supportsPromptCaching: boolean;
  pricing: ModelPricing | null;
}

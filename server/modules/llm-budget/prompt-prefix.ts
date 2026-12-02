/** Stable fields lead; volatile IDs and conversational state follow. No content is dropped. */
export function stablePromptInput<T extends object>(input: T): T {
  const dynamic = new Set(['task', 'steering', 'submitted', 'handoffs', 'coverage', 'feedback',
    'phase', 'conversation', 'previousDiscussion', 'thread', 'contextWindow', 'publicClaims', 'objective']);
  const staticKeys = new Set(['member', 'skills']);
  return Object.fromEntries([
    ...Object.entries(input).filter(([key]) => staticKeys.has(key)),
    ...Object.entries(input).filter(([key]) => !dynamic.has(key) && !staticKeys.has(key)),
    ...Object.entries(input).filter(([key]) => dynamic.has(key)),
  ]) as T;
}

export function cacheBreakpointMessages<T extends { role: string; content: string }>(messages: readonly T[], enabled: boolean) {
  let boundary = -1;
  messages.forEach((message, index) => { if (message.role === 'system') boundary = index; });
  return messages.map((message, index) => enabled && index === boundary ? {
    ...message, content: [{ type: 'text', text: message.content, cache_control: { type: 'ephemeral' } }],
  } : message);
}

# Controlled runtime driver

`ControlledRuntimeDriver` is the sole API tool-loop driver in `research-runtime/`.
It delegates execution directly to `ResearchRuntimeService` while preserving an
explicit `RuntimeDriver` boundary (`id: 'controlled'`).

AI SDK remains a single-request transport behind `ModelStepService` (`maxRetries: 0`,
`stopWhen: stepCountIs(1)`). The durable step journal, transactional budget
reservation, read-first tool batches, cross-day external-write approval parking
and `provider_unknown` recovery are owned exclusively by `ResearchRuntimeService`.

## Why external agent-loop drivers were retired

An earlier read-only `DeepAgentsDriver` (and its LangChain / LangGraph dependencies)
disabled planning, subagents, filesystem tools and automatic summarization to meet
Squabble's financial/accounting invariants, leaving a duplicate read-only loop. It
has been removed; see [ADR 0001: 自研单步持久化工具循环](../../../../docs/adr/0001-custom-durable-tool-loop.md).

## Historical database compatibility

Additive migrations `53_agent_tool_runtime.sql` and `58_deep_agent_driver.sql`
remain untouched in the migration registry for fresh/upgrade catalog parity. Any
historical `agent_runtime_runs` row persisted with `driver = 'deep_agents'` is
normalized to `'controlled'` on read by `RuntimeJournalService`, while new runs
only accept `'controlled'`.

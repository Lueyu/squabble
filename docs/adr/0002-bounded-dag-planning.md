# ADR 0002: Bounded Dynamic DAG Planning with Static Compiler Guardrails

- **Status:** Accepted
- **Date:** 2026-12-02
- **Related:** [ADR 0001 — Custom Durable Single-Step Tool Loop](./0001-custom-durable-tool-loop.md), `server/modules/teams/team-blueprint-planner.service.ts`, `server/modules/teams/team-work-blueprint.ts`, `server/modules/council/council.planner.ts`

## Context

Multi-agent research orchestration faces a classic spectrum of failure modes:

1. **Purely static hardcoded graphs (`planResearchTasks` / manual node wiring):** Predictable and auditable, but rigid—every study objective runs an identical topology regardless of subject specifics or seat specializations, forcing humans to wire dependencies manually.
2. **Unconstrained dynamic subagent spawning ("open-ended supervisor"):** Flexible on demos, but unsafe in production financial workflows:
   - Recursive delegation can create dependency cycles, orphan branches, or unbounded token fan-out.
   - An LLM planner can violate organizational separation-of-duties invariants (e.g., assigning the team lead to specialist work, assigning independent review to the same persistent `agentId` friend, or referencing non-existent `reviews` authority edges).
   - Auto-executing an unreviewed plan bypasses human authority confirmation (`expectedSemanticRevision` / `blueprintHash` CAS).

## Decision

Squabble adopts a **4-Stage Bounded Dynamic DAG Planning** architecture across Team Blueprints (`POST /api/teams/:id/work-plan-propose`) and Council Workflows (`proposeCouncilTaskPlan`):

```text
[1. Dynamic LLM Proposal]
        │  (retryPolicy: 'none', bounded maxOutputTokens, structural metadata only)
        ▼
[2. Pure Static Compiler Guardrails + 1x Diagnostic Repair + Deterministic Fallback]
        │  diagnoseWorkBlueprint / compileWorkBlueprint / validateCouncilTaskPlan
        │  - Acyclic topological sort (cycle & self-dependency rejection)
        │  - Hard cardinality caps (<= 5 specialist works + 1 lead summary; <= 6 seats)
        │  - Separation of duties (lead owns summary only; independent review requires
        │    explicit `reviews` edge and distinct persistent `agentId`)
        │  - At most 1 diagnostic repair turn; deterministic static fallback on failure
        ▼
[3. Human Review & CAS Confirmation]
        │  Proposal is strictly read-only (`dispatchable: false`); never mutates drafts
        │  or dispatches commissions until confirmed via semanticRevision + blueprintHash
        ▼
[4. Deterministic DAG Executor + Per-Node Bounded ReAct Tool Loop]
           CouncilWorkflow + CouncilToolRuntimeService.executeWorkflowTask
```

## Consequences

### Positive

- **Zero hallucinated authority:** A blueprint or task plan never grants data, tool, or trading authority; runtime execution still intersects every node's catalog with `councilRosterToolIds`, `TeamMemberSnapshot.allowedToolIds`, and SQL-pushed `teamSourceGrants`.
- **Predictable worst-case planning cost:** Planning consumes at most `2` JSON completions (`1` initial + `1` diagnostic repair) with `retryPolicy: 'none'`, and degrades gracefully to `buildDeterministicFallbackBlueprint` / `planResearchTasks` (`source: 'deterministic_fallback'`) when a model gateway is down or repeatedly emits invalid graphs.
- **Deterministic execution topology:** Topological tie-breaking sorts ready work IDs lexicographically so LLM array ordering never alters `blueprintHash` or execution order.

### Trade-offs & Non-Goals

- **No mid-flight DAG mutation:** Running commissions do not dynamically spawn new specialist seats mid-execution. Intra-node adaptability is handled by each work node's bounded durable ReAct tool loop (`maxSteps: 6`, read/compute tools only), while cross-seat division changes require a new reviewed commission.

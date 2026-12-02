# Research, execution and provenance contracts

## Durable API tools and external action approval

`council-tool-runtime.service.ts` binds the original owner/session/cycle/member/
turn/attempt to `research-runtime/`. It freezes complete owner facts and exact
dataset version/content hashes, selected connection/catalog and private
evidence. One SDK generation is one durable paid dispatch; tool invocation
identity and budget reservations are separate. `research-core` owns transport,
not a second approval or execution loop, while `ResearchRuntimeService`
(`ControlledRuntimeDriver`) is the sole durable tool-loop owner (see
`docs/adr/0001-custom-durable-tool-loop.md`).

Mixed batches finish bounded reads before parking writes. `tool-actions/` keeps
an expiring exact target/account/arguments/attachments/source/catalog preview;
editing replaces revision/hash and invalidates old confirmation without a model
rerun. Confirmation saves permission, and the original research continuation
rechecks it immediately before dispatch. An action approval is separate from
report adoption, investment-policy confirmation and simulated fills. Source
policy tightening, disabled/deleted sources and stale connection revisions block
new use and final acceptance, including receipts received after cancellation.

`provider_unknown` never authorizes an automatic resend or paid fallback. An
explicit `settled_unknown` close retains possible costs/reservations; later usage
facts are append-only idempotent corrections. A failed final parser can inspect
and reparse the same saved result under frozen input/evidence/hash fences, with
an audited parse attempt and no new provider request. Usage/cost placeholders
remain unknown. Status GETs and cached capability reads never run a probe.

Complete dataset rows and hashes are retained before previews. Computation uses
the exact stored rows; source policy/egress permissions are inherited through
artifacts and rechecked. Local PDF/DOCX parsing retains originals and honest
locators; E2B fixed templates produce hypothetical analytics only. See
`docs/agent-tooling.md` for operation and acceptance limitations.

## Browser-source collection

`read_browser_source` collects only an enabled owned saved browser source. It
cannot take a URL, credential, local profile or browser endpoint. Collection uses
the subscription's ordinary durable job and exact version; rendered excerpts
retain library references through archival, publication and memory. Task expiry
and cancellation reach the browser operation. Login/open/confirm/disconnect are
explicit user-facing connection actions, unavailable to model tools. Browser
state is separately encrypted and never research evidence. Sync commits require
the current source revision, job/token and unexpired lease; login does not occupy
that lease. See `docs/browser-source-collection.md` and migration51.

## V5 research skills and library provenance

The research workspace owns chat history, slash-selected trusted skills and the
strategy library. Skill versions/hashes are pinned to durable requests and member
attempts; public skill/tool receipts describe actual execution, not reconstructed
private reasoning. `/strategy` reuses the saved multi-turn interview and does not
bypass account preview/application. See `docs/research-data-workspace.md`.

`server/modules/data-library/` owns explicit material writes, versioned extraction,
encrypted host-bound subscription credentials and scheduled sync. Search and
research references are owner-scoped and exclude disabled/deleted sources. Exact
material versions can be frozen into research; dependencies must survive report
publication and subsequent memory/research consumption. Historical reports remain
readable. New files/pages never write holdings, cash or transaction records.
Financial-source query results carry their actual capability, source and timestamp;
end-of-day data is not an execution-price feed.

Use this reference for current research, report import, strategy state, channel publication and ledger changes. Paths are relative to the selected checkout. See [repository-map.md](repository-map.md) for current module ownership and `docs/architecture.md` for the five flows. The 2026-11-10 review against `98f073e` plus the V4 working tree covers account combinations, interviews, comparison, overall daily research and channel boundaries below. Sealed research and immutable publication retain their prior boundaries. Earlier verification scopes are recorded in `context-manifest.json`; inspect affected source after subsequent changes.

## Research reports → sealed research → immutable report

V4 `DailyWorkspaceResearchService` starts overall daily research only on an explicit request, freezing all owned account facts and at most five historical personal input versions under the durable receipt. Read and identical create replay never dispatch work. The immutable `overallDaily` marker separates these reports from ordinary research and automatic strategy/channel handoff. Overall recovery preserves the original cycle, frozen evidence and remaining budget: an idle pre-start receipt, recovered independent barrier or failed API summary resumes explicitly without replaying completed openings. Native recovery retains existing task/result fences. Recovered independent messages and token usage publish once. See `docs/v4-daily-and-memory-workspace.md` for routes and exact boundaries.

V4 authoring is separate from research dispatch. `StrategyInterviewService` persists fixed owner/account, exact user wording, suggestions, explicit acceptances and revisioned receipts. Pure parsing leaves ambiguous conditions unresolved; action-side conflicts cannot be stripped away. Preview records interview revision, strategy revision and content hash. `GET /api/strategy-interviews/:id/review` restores the exact saved observation/executable review and examples without rebuilding it. Changing a premise invalidates the dependent answers and preview. A revision of an installed strategy keeps its immutable parent and is staged disabled in only the selected account's draft; stale policy drafts require explicit re-review.

Explicit `price_lt` and `price_gt` remain strict through final execution; missing legacy frequency means once. `user-strategy-frequency.ts` shares verified exchange-day, fill and reservation guards between candidate claim and final account-locked order checks. Daily permission must be explicitly present in user-authorized text; model preparation cannot add it. Rebuilding a profile does not clear execution history. Starting origins are real holdings, virtual cash, owned simulation snapshot or custom positions; only real-origin confirmation compares the current real ledger, while copied/custom snapshots remain frozen.

1. Current `/research/portfolio` mounts `client/src/pages/Analysis/SimpleAnalysisPage.tsx`; `/analysis` mounts the compact `ReportHistoryPage` and the retained `pages/Today/CurrentAnalysisPanel.tsx`. The new `/` overview only reads saved comparison observations. `client/src/api/simple-experience.ts` uses `/api/research/current` and the explicit refresh/cancel/reformat endpoints in `server/modules/experience/experience.controller.ts`.
2. `CurrentResearchService` uses owner/topic/business-date projections, generation sequence/identity and durable submission receipts. Current portfolio refresh dispatches through `DailyChannelResearchService`, which calls `SimpleCouncilService.create` with `researchOnly: true`. `ExperienceModule` wires this route. The older `PortfolioAnalysisService` fallback still exists; do not document it as the default Today pipeline.
3. `SimpleCouncilService` freezes context and executor choices. `CouncilService` persists each independent submission in `council_independent_submissions` before it can influence the later shared stages. Inspect `server/modules/council/council.service.ts` around independent submission/release, `council.dialogue.ts` for stage planning/parsing, and `council.daily.ts` for daily-specific prompts. This is independent research followed by inspection; the current daily job is not a staged public bull/bear debate.
4. The daily challenge must return `reverseCheck`. Outcomes are `critical_counterevidence`, `partially_weakened`, `no_counterevidence_found`, or `unable_to_verify`. Preserve checked premises, findings, evidence IDs and gaps. No counterevidence is not proof; inability to verify remains explicit. Summary preserves coverage and disagreement and separately proposes `executionPlan`.
5. `server/modules/paper-trading/report-execution-plan.ts` validates `schemaVersion: 1`, `parameterOrigin: 'ai_proposed'`, exact evidence IDs, draft entries, validity windows and limits. It derives `readiness` (`ready`, `needs_info`, `no_trade`) and preview; archived derived fields are recalculated, not trusted. Numeric evidence binds a suggested parameter to proposal text, not to an independently proven market fact. Missing/invalid plans never become invented orders.
6. `ResearchDocumentsService` publishes immutable content/sections/snapshots as `research_document_versions`; mutable current pointers and later revocation metadata are separate. The execution section ID is exactly `execution-strategy`. `DailyChannelResearchService.syncPublished` ingests published reports into the channel and may idempotently import a still-valid typed plan as a **draft**. Historical, revoked, expired and prose-only reports must not awaken as fresh automatic strategy proposals.

The first completed daily report and latest discussion-derived report are separate projections (`CurrentResearchService.getDailyReports`). A newer discussion must not silently rewrite the initial report. Past dates are read-only for refresh. Automatic research is also gated by preferences, route readiness and `AutomaticResearchBudgetService`; discovering these methods does not authorize running them.

`parseDailyReverseCheck` in `council.daily.ts` accepts at most sixty `evidenceIds`, matching the existing bounded report evidence inventory. Every ID must still belong to the supplied/validated source set; unknown IDs and sixty-one entries are rejected. Other reverse-check arrays retain their existing twelve-entry/two-thousand-character string bounds. This prevents a valid multi-source check from failing at an unrelated twenty-ID limit without weakening source ownership or allowing unbounded citations.

Execution recovery is persistent: current projections reconcile retained results, native journals retain submission identity, and interrupted native tasks are not replayed automatically. Do not turn read/recovery operations into implicit paid retries.

Native OpenCode model dispatch was reviewed against `c2f15ca` plus working-tree changes on 2026-11-08. `execution-readiness.ts` resolves an unambiguous bare default or override to its advertised `provider/model` ID, preserving the requested reasoning variant. The resolved route configuration is returned internally by `LocalAgentsService.validatedConfiguration` and frozen when a new task is staged, so `researchInvocation` receives it as `--model`. Ambiguous matches refuse dispatch. Existing task retrieval/resume bypasses staging and preserves its original configuration; this fix does not replay a provider call or rewrite native preferences.

### Complete owner input and explicit saved-research continuation

`SimpleCouncilService.resolveContext` creates `Frozen owner context` evidence from owner-scoped records. Its full JSON is atomic: all holdings and recorded cash rows, zero/unknown balances, confirmed investor limits, evidence IDs and capture/as-of times must survive native/API packing. `frozenOwnerEvidence`/`evidenceExcerpts` in `council.rules.ts`, `agentAssignment` in `council.native.ts`, `packDiscussionContext` in `council.context.ts` and workflow work/review packing in `council.workflow-executor.ts` keep those records whole while ordinary sources retain their excerpt budgets. More than twenty frozen records fails explicitly; full request token/byte gates decide fit. Native oversized assignments fail before staging/provider dispatch. Do not solve a no-fit by clipping the account JSON or increasing its limits without authorization. Stored prices remain recorded marks, not fresh quotes.

The daily challenge/summary prompt requires a judgment, basis and next check for every holding, separate cash coverage, confirmed limits and shared portfolio risks. Missing prices/sources and their effect on the judgment remain explicit; supplied holdings or recorded cash cannot be described as missing merely because earlier excerpts omitted them.

`POST /api/research-conversations/:id/resume-report` accepts `ResumeDailyReportInput { requestKey, expectedRevision }` and returns `ResearchConversationView`. The current research action in `/research/portfolio` is `ResumeDailyReportButton.tsx` (**Complete saved daily report**). It first validates a completed-but-unaccepted native result locally; only a needed new check or summary calls AI. `CouncilService.resumeDailyReport` delegates reservation to `council-report-resume.service.ts`:

- Require an owner-matched paused `portfolio_daily`/`researchOnly` session, current revision, no explicit stop, enabled research and a matching original remote task. A completed result takes the local acceptance path below; new provider continuation requires confirmed `failed`/`cancelled` work. Running, interrupted or dispatch-uncertain work does not qualify. Revalidate pinned references. Owner/request-key/input-hash receipts deduplicate the same intent; changed payloads conflict. The client retains the same key and expected revision after a lost response.
- Compare the actual retained opening journal assignment's owner evidence IDs/content with the complete saved context. Keep independent submissions and old tasks/checks unchanged. Append a new full-context challenge and summary when the earlier wire input was incomplete, rather than rewinding old turn indices. Full opening input or a matching completed correction permits a summary-only retry. Calls and budget accounting continue under the existing cap.
- `simple.inputCorrection` and published `coverage.inputCorrection` retain `originalIndependentContextComplete: false`, `contextHash`, `sourceTaskIds`, `revision`, `challengeTurn` and `revalidated`. Summary preparation and publication use the same cycle/revision/turn-bound corrected `reverseCheck`, never an arbitrary older check. Even after successful supplementation, `coverage.complete` stays false for incomplete original openings and the body explains the input supplementation. `coverage.independentDeliveriesComplete` separately records all-member delivery; the report card can identify a corrected summary without claiming the openings had complete input. A completed correction is not permission to relabel the original independent input as complete.

Read/status/startup paths do not schedule this continuation. Never treat an incomplete protocol stream as a validated report or quietly restart paid openings to recover a summary.

A native journal's `completed` state proves provider completion, not contribution acceptance. For a saved challenge or summary rejected by local parsing, `assertSavedDailyResult` validates the task/message identity, owner/session/cycle/member/agent/language/original-task-revision and the original turn's exact frozen assignment. Reservation retains `turns`, `nextTurn` and the remote task ID, increments the session revision and stores `checkpoint.remote.reparseExisting: { promptHash, resultHash, contextHash }`, using SHA-256 receipts. Before local execution, `reparseDailyTurn` rechecks the hashes, identity, input and pinned references; prompt or text changes fail closed. Reparse saved text with the same contribution/source checks; do not change the returned text, bypass invalid citations or call the provider again. Normal `recordTurn` accepts the original turn once without duplicating its public message, sealed opening, usage or call accounting. A valid retained challenge advances to the necessary summary and binds the correction marker to the new session revision; a valid retained summary can publish without another model call. Failed revalidation retains the paused state and prior research. Original incomplete-input coverage remains intact.

Current-view recovery is exact: only the same owner's `daily_research` receipt still pointing to this session follows recovery, preserving its generation sequence and prior readable document. Other owners or replacement requests cannot be advanced by accepting an old result; successful publication reconciles to the exact new archive.

Saved-report reading and recovery have separate boundaries:

- `CurrentResearchView.returnedDocumentId` identifies the available, non-revoked archive for a result whose formatting is pending. `CurrentAnalysisPanel` links to that exact version while keeping any earlier complete report visible; it must not describe returned research as research that has not run. A formatting retry error leaves the saved-report link available.
- `POST /api/research/current/reformat` uses `CurrentResearchService.completedSource` to resolve a retained completed portfolio run or a published daily-team report. It also recognizes old `formatting_portfolio` receipts that actually contain a daily session ID. It imports/reads the saved source under the submission receipt, rejects revoked material and updates the current projection; it does not rerun research or rewrite the immutable report. The task kind becomes `portfolio`/`daily_research` when readable, or `formatting_portfolio`/`formatting_daily_research` while pending.
- `CurrentResearchService.reconcile` can repair failed formatting receipts automatically when their saved material becomes readable. Recovery rechecks owner, visibility/revocation and the failed receipt's task kind/generation sequence before changing the current pointer, and marks an associated automatic task completed. Reformatting and reconciliation can write projection/receipt state: absence of a model call does not make them read-only smoke tests. This recovery change adds no database migration.

For archived simulation reviews, `SimpleReportReader` uses `shared/simulation-review-reading.ts` only for the known source-less `council` envelope with matching account/period identifiers and a valid saved review. It renders archived performance, fees, attribution, execution constraints and data gaps, keeps missing figures unknown, and retains the original snapshot. It neither unwraps unrelated JSON nor rewrites archived content. These reviews omit the execution-plan widget rather than inviting fresh research to invent a missing plan. `ReportHistory.tsx` defaults an unscoped history to category `daily`; category/source filters are distinct. Daily, stock and simulation ledger reviews have visible labels, and the review reader links back to holdings research.

## Account combinations and saved comparison (current workspace)

Reviewed `9e2d83a` plus working-tree changes on 2026-11-09. `PortfolioWorkspaceService` and `portfolio-workspace.controller.ts` own `GET/POST /api/ai-investment/accounts`, `GET/PATCH /:accountId`, `POST /:accountId/pause|resume`, and `GET /:accountId/strategies` with `POST .../draft|preview|apply`. `shared/portfolio-workspace.interface.ts` is the shared contract. The current pages are `PortfolioOverviewPage`, `SimulationAccountsPage`, `SimulationAccountPage` and `AccountStrategyCombinationPage`; exact files are in the repository map.

- New named accounts reuse the existing opening preview and keep every other account's policy, positions and execution state unchanged. `isActive` means non-archived; browser selection is not a trading-state mutation. Archived and unmanaged accounts stay visible with their actual status; unmanaged accounts require explicit adoption before combination writes.
- Owner strategy drafts/confirmed history remain reusable source records. `ReportStrategyTarget` imports an exact report source, stages a disabled allocation in the selected account draft, and preserves account/draft identity during navigation. Saving a draft does not activate it. Confirmed strategy deletion is rejected; draft deletion remains a tombstone.
- Each account stores assignments plus combination draft, preview and immutable revision snapshots. Up to thirty distinct assignments are accepted; enabled positive budgets total at most 100%. Cross-strategy overlapping direction/target conflicts name both source entries. Enabled combinations allow at most 100 distinct execution symbols, enforced during preview and compilation. Fixed reviewed rules bypass only the separate twenty-symbol **per-market daily AI discussion** cap; non-fixed AI plans remain bounded.
- Preview revalidates owner, strategy revision, saved strategy preview and exact report/message sources. Apply requires account, `expectedPolicyRevision`, saved `previewHash`, complete allocations and `requestKey`; it rechecks the fifteen-minute preview, stable combination hash and source availability/revocation under owner/account/policy locks. One transaction confirms drafts, installs assignment/revision records, increments policy revision, cancels only that account's candidates/reservations and compiles one profile/mandate. Receipts are account-scoped; changed same-key payloads conflict. Legacy `user_investment_strategy_current` is not combination authority.
- `strategy-allocation.ts` caps attributed buy exposure after the account cash floor, including filled attribution and live reservations. Budgets do not rebalance positions or create sub-ledgers. Effective limits retain the tighter account/strategy bounds. Final paper execution rechecks all shared cash, pending risk, portfolio limits, enabled membership, source strategy/entry and policy revision; runtime reconstruction does not replay an already-filled entry.
- `StrategyScheduler` and `StrategyService.tick` execute explicit owner/account pairs. Pause affects that account's buys, sells and protective exits; resume revalidates sources and requires a fresh evaluation. Separate `PortfolioValuationScheduler` claims real/paper observation slots according to market sessions, including paused but excluding archived accounts. `PAPER_TRADING_ENABLED=false` stops both schedulers. The old fifteen-minute daily compatibility writer does not replace retained intraday facts. Public quote identity/time/freshness, final ledger fingerprints and database-clock claim expiry bound capture. Old unscoped APIs retain multi-account ambiguity and managed-account guards.
- `GET /api/ai-investment/comparison` accepts the existing periods and owned account IDs. It remains a read-only repeatable-read projection: day/week retain observations, month uses real hourly representatives, longer periods use daily representatives. Original return origins, unknown points and financial discontinuities survive aggregation. Paper intraday unknowns cannot be overwritten by legacy daily known rows. Separate labelled equity connectors may span ordinary missing intervals, but never create values or comparable returns across financial boundaries.
- Return methodology is `saved_valuations_no_external_flows`, not a cash-flow-adjusted TWR. Two trusted observations and unchanged flow/cash/position checkpoint identity are required. Estimated/unknown continuity or changed cash flow/baselines produce null returns; unknown equity is never zero. An intraday discontinuity cannot disappear in daily sampling. Shared positions and allocation budgets do not establish per-strategy performance attribution.
- Migration 45 adds `portfolio-workspace.schema.ts` tables and account-bound profiles, backfilling only unambiguous live legacy authority. Startup reruns historical SQL: preserve the old index names with scoped definitions, and keep migration 42's `portfolio` recognition so restarts neither rebuild owner singletons nor cancel valid combinations. Verify a fresh database, upgrade and full second startup after two accounts are running.

## Exact source → draft → explicit application

`UserInvestmentStrategyService.accountSnapshot` reuses the exact confirmation
instant for both its returned snapshot and persisted `updatedAt`; a second clock
read must not make an immediate `get` differ from the confirmation receipt. The
advancing-clock regression is `user-investment-strategy.clock.spec.ts`.

Daily simulation journey reviewed against `5dc6bdd` plus this change:

- Current `ReportExecutionPlan`/`ReportStrategyTarget` imports the exact selected source into a chosen account draft, disabled until reviewed and applied through the combination API. Legacy strategy/order query links remain navigation inputs; they do not select or activate global authority.
- New daily publications with a missing/invalid proposal preserve `executionPlanError` and get a `system_observation` fallback from `createReportObservationPlan`. The parser forbids directives, mandates, risk limits and evidence claims in that fallback, and provider output cannot claim this origin. It is explicitly labelled system-authored, can be copied as an observation, and never creates automatic trade instructions. Existing archives are not rewritten. Background handoff continues skipping no-trade plans.
- Editing confirmed typed instructions without changing their reviewed text uses deterministic preview; changing instructions invalidates the old interpretation. Applying requires both an initialized account and policy, plus the existing revision/hash/source transaction checks.
- `DELETE /api/investment-strategies/:id` checks owner and `expectedRevision` and soft-deletes only drafts via migration 44's `deleted_at`. Revisions/preparation receipts remain, late preparations cannot restore the draft, and automatic report import respects the tombstone. An explicit user import may copy that report again.
- Retained single-account `POST /api/ai-investment/remove-strategy` checks `strategyId`, `expectedRevision`, `expectedPolicyRevision` and `requestKey`. In one owner-fenced transaction it pauses the account/policy/mandates/builders, clears current strategy authority and cancels signals, orders, reservations and cycles. All automatic actions, including protective exits, stop. Confirmed snapshots and trades remain in history.
- The channel hides deleted draft proposals. Actual partial and complete fills publish visible factual `nudge` receipts with `/paper/:accountId?orderId=…` links; a repeated ledger observation does not publish again. Briefs renew for a new strategy context, preserve the previous threshold observation and require a new crossing before repeating a reminder. Expired/revoked evidence remains blocked. Observation-only confirmed strategies are labelled as observations, not active trading rules.

| User intent | Concrete entrypoint | Effect |
|---|---|---|
| Read the report's proposed plan | `client/src/components/ReportExecutionPlan.tsx`; `server/modules/research-documents/research-documents.controller.ts` | Read exact version and validated execution plan |
| Inspect source addition | `POST /api/investment-strategies/source-preview` | Resolve report version/section or released message into a bounded source snapshot |
| Import to a draft | `POST /api/investment-strategies/import-source` | `UserInvestmentStrategyService.importSource`; creates/reuses an exact-source draft, not a running policy |
| Add to a chosen draft | `POST /api/investment-strategies/:id/add-source` | Adds source and entries under expected revision; rejects incompatible proposed validity periods |
| Edit or deterministic preview | `PATCH /api/investment-strategies/:id`; `POST /:id/preview` | Updates draft revision; editing invalidates prior preview |
| Prepare an explanation | `POST /api/investment-strategies/:id/prepare`; `GET /:id/preparation` | Explicit, durable single-request claim; status read does not rerun the model |
| Apply an account combination | `POST /api/ai-investment/accounts/:accountId/strategies/apply` | Atomic snapshot confirmation, account-scoped policy/runtime replacement and candidate cancellation |
| Retained single-strategy apply | `POST /api/ai-investment/apply-strategy` | Compatibility flow; rejects ambiguous current account |

The draft controller is `server/modules/paper-trading/user-investment-strategy.controller.ts`. Current combinations use `PortfolioWorkspaceService.apply` and `UserInvestmentStrategyService.accountSnapshot`; the retained single-strategy apply endpoint is in **`server/modules/paper-trading/investment-policy.controller.ts`**, calling `InvestmentPolicyService.applyStrategy` and then `UserInvestmentStrategyService.confirmInTransaction`. There is no substitute standalone strategy-confirm endpoint to guess. Current account review uses `client/src/api/portfolio-workspace.ts` and `/paper/:accountId/strategies`; reusable source and draft editing use `client/src/api/investment-strategies.ts`. The retained single-strategy section uses `client/src/api/ai-investment.ts`. Their components live under `client/src/features/investment-strategies/`.

Source rules:

- Use exact `{ kind: 'report', versionId, sectionId? }` or `{ kind: 'message', messageId }`. The `execution-strategy` section revalidates the snapshot's typed plan; importing an arbitrary prose section supplies observation material, not inferred executable parameters.
- `shared/strategy-source-reading.ts` is the shared readable selection contract: `strategyImportSections` excludes an `execution-strategy` placeholder when the plan is missing/invalid and excludes sections whose shared reader yields no research text, including internal metadata. `strategyImportReadableContent` derives the selected section or whole readable report and retains public source links without raw evidence JSON. UI selection and backend resolution use the same contract; an unavailable typed plan can be replaced by a real readable research section, never accepted as a fabricated plan.
- Freeze source key, content, readable content, content hash, capture time and original creation time. Report source must be owner-accessible, valid and available; progress events or unreleased/empty discussion messages are not usable opinions. Confirmed strategies are immutable; start a derived draft to change one.
- Raw report source and derived readable text are each bounded to `STRATEGY_SOURCE_MAX_CHARACTERS` (200000). Ordinary research passes through `splitStrategySourceText`, producing lossless observation entries of at most `STRATEGY_ENTRY_MAX_CHARACTERS` (12000): paragraph/line boundaries are preferred, separators stay intact and surrogate pairs are not split. Concatenating entry text recovers the complete readable source. Every part pins the same source key; the exact raw content and its existing `contentHash` stay unchanged. One source may consume multiple entry slots. Splitting adds no directive or mandate rule and performs no AI call.
- Preserve proposed periods and risk limits. A plan whose period does not fit an existing draft is rejected rather than silently clipped. `sourceAddition` in `user-investment-strategy.rules.ts` is the source-to-entry contract; only a `ready` report plan retains executable directives, while `needs_info` entries remain observations.
- Source preview, import and add-source enforce the existing twenty-source/twenty-entry capacity before saving, including all split entries and an existing draft's content. Duplicate-source requests retain their existing idempotency. Capacity, readability or plan failures explain the cause in English/Chinese and permit another section or draft selection; they do not require retrying AI research. Typed-plan parsing, source ownership/revocation/availability, expected revisions, confirmation hashes and final execution fences are unchanged.
- Import is not authority. Automatic daily draft handoff is deliberately separate from the user's apply action.

The retained single-strategy apply requires `{ strategyId, expectedRevision, previewHash, expectedCurrentId, requestKey }`. Within an owner-fenced transaction it checks the current pointer, draft revision, freshly derived preview, source validity and exact content hash. It cancels old investment candidates, changes policy revision/status, enables the paper account, installs the investor mandate and records decision context. Same-key changed requests conflict; repeated compatible requests return their receipt. A stale preview is a conflict, not a cue to silently recompute and apply without review.

## Hashes are different contracts

| Contract | Implementation | What must remain stable |
|---|---|---|
| Research content/submission identity | `contentHash` in `server/modules/research-documents/research-documents.rules.ts` | Recursively sorted object keys; array order retained; SHA-256 of JSON |
| Strategy source snapshot | `resolveSource` in `server/modules/paper-trading/user-investment-strategy.service.ts` | SHA-256 of exact saved source content string, distinct from the full report payload hash |
| Strategy confirmation preview | `strategyContentHash` in `server/modules/paper-trading/user-investment-strategy.rules.ts` | SHA-256 of `JSON.stringify({ content, sources })`; import derives preview from returned persisted JSONB, so pre-insert key order cannot produce a different confirmation hash |
| Account combination preview | `combinationHash` in `server/modules/paper-trading/portfolio-workspace.rules.ts` | Account/policy identity, budgets, enabled flags, persisted source/content and compiled authority; excludes volatile timestamps |
| Investment action receipts | `investmentHash` in `server/modules/paper-trading/investment-policy.service.ts` | Canonical action payload plus owner-scoped request identity |
| Channel template/finding/delta | `server/modules/channel/channel-hash.ts`, `channel-contract.ts` | Canonical payload, exact template revision/hash, resolved slots, source revisions/evidence card and runtime dependency digest |
| Transaction import concurrency | `ledgerHash` in `server/modules/import/transaction-import.rules.ts` | Batch input and current ledger/positions/cash revision at preview/commit |

Do not consolidate these helpers based on similar names without reviewing stored records and compatibility. `previewHash` sent by the client is the saved strategy preview's `contentHash`, not a newly invented hash of displayed prose.

## Applied strategy → simulation

Holdings copy navigation uses `/paper?seedReal=1`, now consumed by `SimulationAccountsPage` and `CreateSimulationAccount`. It opens the existing quote/FX preview and explicitly creates a named independent account. It does not confirm a creation or restart another account through navigation. Retained `AiInvestmentPage` and `PaperPage` are not the current routing authority.

`server/modules/paper-trading/user-strategy-runtime.ts` compiles enabled account assignments into one investor mandate and account-bound builder profile, preserving original strategy/entry identity. Its single-snapshot installer remains a compatibility wrapper. `strategy.scheduler.ts`/`strategy.service.ts` evaluate rules; `strategy-route.rules.ts`, portfolio-risk checks and `paper-trading.service.ts` control final order placement. Configured, currently effective, monitoring, awaiting review and filled are different states.

Keep these fences at the final transactional boundary:

- Owner, paper account, strategy/revision, policy/revision and mandate must still match; applying/replacing/pausing invalidates stale candidates.
- Respect directive validity, expiry, constraints, fresh usable quote, market session, sizing/cash/exposure limits and required AI/Council review. A successful report or approved sentence alone cannot bypass the order boundary.
- `ResearchDocumentsService.assertExecutionSourcesInTransaction` checks exact version/section references, revocation, source existence, availability time, future data and transitive frozen dependencies under the owner fence. Historical labels alone do not clear dependency failures.
- Pausing stops all automatic trading, including protective exits. Resume requires a confirmed user strategy and fresh evaluation. `StrategyMonitorService` records offline intervals instead of inventing fills during downtime.
- Fills update the **paper** account/positions/order/trade ledger. There is no broker order submission or automatic update to recorded real holdings/transactions. Compare `simulation-ledger.ts` with `server/modules/transactions/transactions.service.ts` before changing accounting.

`SimulationExperimentsService.review` uses actual `valuedAt` observations: a baseline and same-instant snapshot count once, while equal NAV at later distinct timestamps counts again. `SimulationReview.valuationCoverage` is `initial_only`, `observed_period`, `unknown_timestamp` or `incomplete_period`; `openingValuedAt`/`endingValuedAt` identify the covered interval. Initialization alone has no period profit/return/excess return or observed drawdown; a later equal NAV can be a valid zero change. Missing timestamps prevent claiming a measured period, and missing strategy-switch valuations still leave attribution unknown. `drawdownCoverage: 'unknown_timestamps'` exposes date-only legacy samples. General `modelNotes` are separate from actual `gaps`; the reader renders each note once and warns when old archives have unknown time coverage without changing saved numbers. No fills or unchanged NAV cannot validate a research thesis, and observed interval coverage does not establish a complete calendar day.

## Channel publication is a separate pipeline

The current `/council` UI reads `/api/channel?accountId=...`; daily research transcripts are not its feed. `ExperienceScheduler` reconciles research, synchronizes published daily reports, ticks briefs and monitors owners. The durable publication types are in `shared/channel.interface.ts` and tables in `server/database/channel.schema.ts`.

Two source paths converge at a publication gate:

1. **Compiled brief:** `ChannelBriefsService` compiles current published report artifacts into registered templates. It checks report/version validity, same-day context, expiry and current strategy revision. Price-cross conditions require sourced typed thresholds and a resolved ticker; no ticker/threshold is inferred from prose. Dispatch is deterministic and does not start a model request.
2. **Background finding:** `ChannelService.ingestFinding` validates owner, episode, exact anchor, material semantic delta and evidence card through `sealFinding`. The server seal includes payload hash, dependency digest and compiler version. `no_counterevidence_found` cannot publish a finding; `unable_to_verify` requires a new material gap. Arbitrary model claims or an `approved` field cannot substitute for this seal.

`publishTemplate` or sealed finding rendering then passes `canPublish`, template/slot validation, freshness/correction checks and deduplication. `commitBubble` persists bubble, episode advance, applicable memory and `channel_outbox` rows in the same transaction. `poke` queues stream and notification destinations; lesser weights queue stream. This is durable application delivery, not a claim of exactly-once external notification receipt.

`channel-runtime.ts` and `channel-executions.ts` project the selected account, all enabled assignments and actual simulated executions. Multiple non-archived accounts require explicit selection; selecting is read-only and does not run recovery or create preferences. Shared research stays visible while account bubbles/pending items/notifications are filtered. Monitoring iterates accounts, keys events by account/strategy/revision/entry, and rechecks effective rule membership under the owner fence at publication. Fill links and receipts retain account and original strategy-entry identity. The UI must not imply a configured strategy is active or a signal is a fill. Channel actions are idempotent user decisions/navigation; they do not replace `/api/ai-investment/apply-strategy`. Questions use a bounded single-tool fact-check path, with deferred questions and interruption recovery, not an automatic full debate.

Personal memory also has provenance: `channel-memory.service.ts` saves an explicitly selected user's exact quote. System snapshots, absent adoption reasons (`unrecorded`) and later user reflections are distinct. Do not infer a user's reason or psychological state from strategy outcomes.

Fact questions persist the selected `accountId` and original research context in their request receipt and deferred items. Simulated cash/positions read that owned account's ledger; an unscoped request retains recorded real-ledger semantics. Retry keys cannot be retargeted to another account, and deferred questions inherit their original scope. The pending drawer is account-scoped and excludes the already pinned item. Public research logs and report versions remain owner-wide and are labelled separately. Old home report/strategy links redirect to their exact retained content.

## Real asset ledger and imports

Real assets are recorded in holdings, transactions, closed positions and cash accounts. Screenshot holdings batches (`server/modules/import/import-batches.service.ts`) and transaction-file batches (`transaction-imports.service.ts`) are distinct operations. Both expose preview/commit flows in `server/modules/import/import.controller.ts`; preview is not commit.

Transaction imports classify broker/source identities and fingerprints, return batch and ledger revisions, and commit selected eligible rows only after rechecking both revisions under an owner lock. They call `TransactionsService.createInTransaction`, preserving source batch/raw-row provenance without nested commits or synthetic deposits. Insufficient cash and baseline/history conflicts need explicit correction; do not silently create cash to make an import pass.

`server/database/asset-ledger.schema.ts` stores position baselines and cash-confirmation receipts. Screenshot commits use `server/modules/import/position-checkpoint.ts` to record the checkpoint and covered ledger rows. `TransactionsService` reconstructs positions around baselines and protects already reconciled cash history. `CashAccountsService.confirm` uses request keys and expected update timestamps and records which transactions a confirmation covers. The retained paired cash-top-up endpoint represents a separate explicit user request; ordinary transaction/import paths must not inherit it.

`PortfolioMetricsService` reads recorded assets, quotes, FX and value points for the retained Today projection. The current overview instead reads saved points through `PortfolioComparisonService`. Keep source/time/coverage visible: recorded balances are not broker synchronization, quote retrieval is not exchange-live execution, missing FX/data is not zero. Import-to-research handoff in `server/modules/experience/import-analysis-handoff.service.ts` freezes analysis requests; it is not trading authority.

## Targeted verification

Use [development-and-tests.md](development-and-tests.md) for commands and disposable database setup. Relevant existing regression families include:

- Research: `server/modules/experience/daily-channel-research.integration.spec.ts`, `server/modules/research-routing/research-entry.integration.spec.ts`; `server/modules/council/` independent/daily/publication suites; `server/modules/research-documents/research-documents.integration.spec.ts`.
- Complete input and paid continuation: `server/modules/council/council.owner-context.spec.ts`, `council.context.spec.ts`, `council.daily.spec.ts`, `council-report-resume.integration.spec.ts`; `client/src/utils/resume-daily-report.test.cjs`. Cover intact full JSON/cash/limits, ordinary-source budgets, refusal before staging/dispatch, actual saved wire comparisons, unchanged openings, idempotency, stale/foreign/ambiguous-task rejection and corrected-check identity across summary retries. The resume integration requires a disposable `COUNCIL_TEST_DATABASE_URL` and asserts that prerequisite rather than silently skipping.
- Saved report recovery/reading: `server/modules/experience/report-recovery.integration.spec.ts` (requires `EXPERIENCE_TEST_DATABASE_URL`); `client/src/utils/current-report-recovery.test.cjs`, `simulation-review-reading.test.cjs`. Cover old daily receipts, exact returned-version links, owner/revocation boundaries, unchanged archives, unknown figures and no executor calls.
- Simulation observation coverage and report identity: `server/modules/paper-trading/simulation-review.integration.spec.ts`, `simulation-experiments.integration.spec.ts`; `client/src/utils/simulation-review-reading.test.cjs`, `report-kind-reading.test.cjs`. Cover a single initialization observation, later true zero changes, missing timestamps and strategy-boundary valuations, one-time model notes and separate research/ledger labels. Database cases require a disposable `STRATEGY_TEST_DATABASE_URL`.
- Report/strategy boundary: `server/modules/paper-trading/user-investment-strategy-report.integration.spec.ts`, `user-investment-strategy-preparation.integration.spec.ts`, `user-strategy-order-boundary.integration.spec.ts`, `user-strategy-runtime.integration.spec.ts`.
- Readable and long report imports: `server/modules/paper-trading/strategy-source-reading.spec.ts`, `user-investment-strategy.rules.spec.ts`, `report-source-import.integration.spec.ts`; `client/src/utils/investment-strategy-source.test.cjs`. Cover missing/invalid placeholders, metadata/source-link projection, paragraph/Unicode losslessness, unchanged raw source/hash, observation-only additions without model calls, preview/save capacities, reselection and unchanged typed-plan guards. The new report-source integration asserts a disposable `STRATEGY_TEST_DATABASE_URL` rather than silently skipping.
- Channel: `server/modules/channel/channel-contract.spec.ts`, `channel-briefs.service.spec.ts`, `channel-durable.integration.spec.ts`, `channel-question-account.integration.spec.ts`; `client/src/utils/channel-workbench.test.cjs`, `channel-account-selection.test.cjs`, `channel-question.test.cjs`.
- Real ledger: `server/modules/import/asset-ledger.integration.spec.ts`, `transaction-import.spec.ts`; `server/modules/transactions/asset-ledger.spec.cjs`; `client/src/utils/transaction-import.test.cjs`.
- Current UI import/apply: `client/src/utils/report-execution-plan.test.cjs`, `investment-strategy-source.test.cjs`, `strategy-preparation-flow.test.cjs`, `today-strategy-editor.test.cjs`.

For a contract change, update the affected diagram and this reference in the same change. If only presentation or an internal implementation changes, record a reasoned no-architecture-impact review rather than editing diagrams cosmetically. Do not verify by launching personal research, applying a live strategy or mutating an installation's ledger.

Operational read boundary: `readChannelRuntime` is a repeatable-read projection.
`ChannelService.projection` now reads stored preferences and supplement status without
recovering jobs or initializing preferences. Background jobs retain recovery duties;
questions, actions and notification acknowledgements remain explicit writes.
See [deployment-and-recovery.md](deployment-and-recovery.md).

Import/history refinement: successful import commits enqueue only asynchronous public market-data preparation. `/api/portfolio-history` and comparison current marks may warm dated price/FX caches but never rewrite holdings, recorded NAV or returns. Historical reference lines use current quantities, are labelled separately from actual account observations and preserve gaps and source dates. Archive requests carry account, expected policy revision (nullable only for legacy accounts) and request key; owner/account locks serialize archive with final fills, stop only that account, and preserve historical financial records.

Migration67 adds retained paper observations, per-slot capture claims and real/paper `marketQuotes` facts. The recent reference reader consumes only selected owned quote facts, never stored NAV subtotals, to revalue current quantities. The last valid positive-coverage observation fixes a partial ticker set; both daily and observed references are recalculated from constituent facts for that same set, with the original whole-position denominator, explicit `COHORT_EXCLUDED` gaps and unknown full value. A later zero-coverage point stays unknown without erasing previous history. Missing or corporate-action/price-basis boundaries of retained constituents remain distinguishable. Quote timestamps are genuine; daily rows have no fabricated time. Intraday FX uses strictly earlier dated rates. Unchanged market facts do not become a stream of fictitious new prices. Sampling-only US Tencent time parsing checks explicit EST/EDT, minute/date evidence and the verified New York calendar; ordinary order quoting is unchanged.

Reference equity can show a separate warning connector across unverified price
or convention intervals. It keeps nulls and source risks, is silent and excluded
from tooltip values/account selection, and cannot create a NAV/return point.
Actual-record financial boundaries and all return gaps remain unbridged.

Research record deletion uses owner-fenced receipts and expected immutable version/session revision. `POST /api/research-documents/versions/:id/delete` tombstones and revokes exactly that version; latest-generated may point at a remaining visible sibling, while adopted points are cleared rather than silently re-adopting. `POST /api/research-conversations/:id/delete` rejects active or provider-uncertain work until settlement, hides that task and blocks late callbacks; its already published versions remain in report history. The original council source identity matters: deleting a manually revised sibling must not invalidate an unrelated original. Legacy synchronization cannot resurrect a tombstone. Memory keeps provenance but marks unavailable sources; new resolution, final account-locked execution and owner-locked channel publication recheck deletion. Financial ledgers and immutable execution snapshots are retained. Migration49 must accompany all readers selecting the new lifecycle columns.

## Team commissions and fixed attribution

Organization edges never dispatch work. Explicit commission confirmation freezes team/account/source versions, a unique final lead, workKey dependencies, reviewer identities and original budget. The existing Council workflow executes those assignments; JSON raw responses are privately persisted before parsing, and local reparsing does not replay the original model call. Paid revision limits are global to the commission. Recovery invalidates exact descendants and preserves independent accepted branches. Final publish and memory archival recheck team grants/binding under the team then memory owner locks. Derived reports retain their original team input dependencies and obey the shared transitive source fence. Adopting an exact decision preserves `teamDecisionRefs` through saved combination, preview hash, apply transaction and signal/order/trade links. Existing confirmed rules may continue only with their original applied event and an explicit handover continuation; ordinary configuration publication is not an account pause.

Role source permissions are intersected with exact work, reviewer and dependency inputs by `server/database/team-member-sources.ts`; session evidence and discussion tools cannot expand that set. Shared team memory observes the receiving roles and account. `team-strategy-sources.ts` detects Team-derived report ancestry; user forks/revisions require fresh exact authority, and message sources must match the accepted attempt. Owner history updates use live report evidence independently of the original dispatch deadline; late Agent archival keeps the dispatch fence.


## Automatic team cycles and individual identity

Removing a team from the list/detail uses the existing archive preview and
confirmation with `pause_all`. It retains history and the account, but makes
the team read only. The preview freezes standing agreement identity/revision/state;
confirmation rechecks and pauses it, writes its immutable revision and cancels
only reserved cycles with no dispatched commission, in the same archive
transaction. The advanced archive path can still explicitly keep confirmed
rules; its automatic research agreement is stopped either way. A delayed or
replayed pause/reconcile can stop an account only while its active binding still
belongs to that exact agreement. Team archive does not permit late publication,
automatic adoption/application or replay of unknown provider work; original
receipts, cost reservations and financial records are retained.

The user's explicit startup agreement authorizes a bounded system actor for one team/account/version. Each finite cycle reserves cross-cycle ceilings, creates an ordinary commission, adopts only its exact accepted report and imports the persisted `execution-strategy` section. Final apply atomically records the cycle and system authority after agreement revision, binding, source, roster and account fences. Later report edits do not inherit this authority. Existing user drafts are retained. The independent paper ledger starts from an explicitly reviewed real snapshot; real-ledger writers are unchanged.

`TeamCommissionWorker.project` separates unknown external billing from unknown execution. A running native attempt with `externalUsageUnknown` stays running so the next authorized review/work dispatch can pass the existing cycle fence. Explicit task/attempt `uncertain` states still stop new dispatch; fee reservations and original receipts remain unchanged. Restart recovery is not an automatic native replay.

`CouncilService.recoverTeamSession(check_existing)` may passively settle an exact failed/cancelled native Codex receipt only with matching owner/member/message/session/cycle/revision, the last process event showing a nonnegative integer exit code, and a released native slot. It neither dispatches nor fabricates zero usage. Missing exit evidence, restart-created interruption, Companion tasks, other providers and still-running work remain uncertain; an empty runtime map alone proves no termination or upstream settlement.

Roster versions preserve each person's base instructions, preferences and source/tool ceilings. Team role duties are separate. Runtime recall selects one actual personal/conversation/team scope and exact frozen inputs; source sharing preserves original provenance and current grant intersections. Archive prevents selection/new paid dispatch, while exact durable dispatch proofs allow pending output to settle. It never defeats pause, revoked sources/tools or disabled executor fingerprints. One persistent person cannot count as two independent workers in a commission. Single-person research replies directly; an explicit/template moderator is preserved rather than overwritten by array order.

Profile identity is separate from capability configuration. Migration66 stores a validated animal avatar on `agent_roster_profiles`; name/description/avatar edits increment profile revision without creating a capability version or expanding permissions. New personal Council members and team commission members freeze their name/avatar; old snapshots retain compatible fallbacks. `shared/agent-working-instructions.ts` adds saved response preferences to base instructions in both paths. English recommended creation persists English template text. None of these display fields replace pinned version, source/tool or execution proof checks.

Guided startup persists pre-start drafts and progress in owner-partitioned tab storage. Account-token decoding only chooses a cache key, never establishes authorization. Every referenced resource in an old unscoped record must pass owner-scoped APIs before migration. Before dispatching each step the client retains the exact input; lost-response retries preserve both key and payload. Resolved obsolete progress can end while retaining created resources and receipts; pending unknown operations cannot. Restoring a cache neither confirms a new startup agreement nor changes final account application authority. Import save continuation and investment/holdings navigation also do not dispatch research or write orders.

A2A persists invocation intent before SendMessage, retains encrypted raw output before parsing and queries the original task after interruption. Unknown dispatch without a remote taskID cannot be safely resent. Card structure claims become verified only after real domain acceptance. Internal model/tool/token/fee information is unknown unless actually observed; no synthetic child spans are emitted.

## Council guard, context and prompt provenance

For intermediate Council API checks, read `server/modules/council/council-runtime-guard.ts` and both adapters in `council-tool-runtime.service.ts`. Exact selected authority vectors are persisted with the run; workflow/member-attempt guards ignore unrelated global turn/inflight progress. Old unstamped Council runs may reconcile saved usage offline but require a newly authorized run for dispatch/publication, never a refreshed snapshot; full freeze/acceptance checks and real tool/dispatch fences remain mandatory. There is no owner-wide invalidation or new guard migration. `council-history.ts` packs extractive pins, source IDs, recent raw text and older summaries within the caller's token budget. Decimal amounts, units and dotted tickers are intact; explicit matching revisions retain supersession provenance. `research-core/prompt-registry.ts` supplies stable public `id@semver#sha256` strings for request hashes, encrypted steps and span producers. The disposable PG component fixture is `scripts/fixtures/w2-track4/guard-benchmark.ts`; its strict URL allowlist permits only the dedicated Track 4 test database and it never calls a provider.

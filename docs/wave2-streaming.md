# Research conversation streaming

## Public conversation and background progress

`GET /api/research-conversations/:id/events` requires the existing `NeedLogin` guard and uses the ordinary owner identity. Clients use the shared authenticated axios client with its fetch streaming adapter and token refresh; credentials never appear in URLs. Active subscriptions rotate after at most about 25 seconds so reconnect re-enters the current login guard and refresh path. Opening/reopening this GET cannot create a run, resume one or call a model. The POST request and durable dispatch identity remain the only execution authority.

`council_stream_events` is supplied by migration 69: `session_id`, bigint `seq`, `owner`, `revision`, `event_type`, `payload`, primary key `(session_id,seq)`. No timestamp column is required by the implementation. Appends lock the current live session, verify its owner/revision/status and team execution fence, then allocate `max(seq)+1` under the same lock. Readers order by the underlying bigint column, not its string projection. Cursor IDs stay decimal strings end to end to avoid JavaScript integer rounding.

Events:

| Event | Payload / semantics |
| --- | --- |
| `text_delta` | `revision`, `streamId`, `memberId`, `text`, `provisional:true`; a public unverified preview |
| `progress` | Existing sanitized activity kind, status, member and public summary |
| `reset` | Clear a matching preview, or clear stale previews and adopt an explicit `cursor` when replay history is missing; never dispatch |
| `snapshot` | The existing authenticated conversation projection; no cursor, authoritative saved state |
| `unavailable` | Empty object; stop subscription after visibility revocation/deletion without exposing diagnostics |

`Last-Event-ID` accepts only a canonical nonnegative decimal string up to 18 digits. Each indexed event read returns current session status, revision, modification time and the latest cursor in the same query. Every private event or snapshot emission rechecks pinned sources and team scope; light idle reads check owner, deletion and revision without fully hydrating the conversation. Old revision text is not replayed. A disconnected browser cancels only its subscription. Explicit stop requests reach provider AbortSignal through bounded run/session liveness checks. A reconnect only replays persisted events and then reads current state.

Same-process commits wake subscribers immediately. A 750ms bounded wake covers other workers and restart. Snapshots reuse saved public activities and runtime state, so background work is visible without the research UI's former two/three-second polling. The server closes terminal streams after draining pending batches. No model/tool arguments, reasoning delta, credentials or raw validation diagnostics are emitted.

## Safe first text and bounded persistence

Ordinary conversation and workflow model outputs are structured JSON. `PublicJsonStream` recognizes JSON string boundaries and exposes only root `content` and `response.thesis`; nested tool arguments, review verdicts, reasoning and JSON syntax remain private. Code-fenced or incompatible output may have no preview; final validation follows the existing parser. Preview text uses React escaped text, not HTML or raw Markdown. A preview never authorizes publication, strategy application or trading.

The first safe text is persisted immediately. Later text is batched at 75ms or 512 characters, with a timer so a silent upstream cannot strand the final pending fragment. Source/runtime authority is checked at writes rather than each token. Pending writes drain before the final response is returned; preview cleanup does not replace a durable model receipt. Canonical publication and unknown-cost accounting remain in their existing services.

## Model transport and timing

`generate()` remains unchanged. `stream(request, signal, observer)` is additive; the durable runtime selects it only with an explicit observer. Local agents and non-observed callers keep their existing transport. AI SDK retries remain zero for the streaming transport. LlmService streams under its existing reserve/settle/response-receipt path, with no retry after a potentially billed stream starts. Midstream failure/cancel settles conservatively and leaves runtime `provider_unknown`; replay cannot resend an unresolved dispatch.

`ModelStreamObserver.onText` returns publicly projected text; `flush` drains pending writes; `reset` removes the corresponding preview. `onTiming` receives `requestStartedAtMs`, `firstVisibleTextAtMs`, `lastVisibleTextAtMs`, `ttftMs`, `tpotMs`, `totalMs`, `retryCount`. First/last values are sampled when the public projection returns a nonempty visible text fragment; they are transport observations, not browser paint timings. Empty/tool/reasoning events do not count. Queue/guard/assembly are not invented. `outputTokenBasis:'visible_text'` is an explicit denominator claim; structured JSON observers omit it, so TPOT stays null. Tools, reasoning or unknown token counts also make TPOT null. Otherwise TPOT is `(lastVisible-firstVisible)/(outputTokens-1)` only for more than one known output token.

LlmService updates its correlated `model-attempt` span. ModelStep observations use the durable step/session/cycle/revision identity in `observer.context`; unscoped calls do not create synthetic traces. `reportedModel` records the provider response identity separately from the configured model. SDK cached/reasoning usage fields and raw OpenAI-compatible cache/reasoning detail fields survive streaming parsing. Incremental transport uses DNS-pinned public HTTPS and preserves streaming bodies rather than buffering an entire response.

## Data flow

When a provider accepts `stream: true` and replies with `application/json` or an application subtype ending in `+json`, both the SDK adapter and `LlmService` read that response under the original provider slot, up to 512,000 bytes. The ordinary completion decoder and receipt path handle the result. This uses one provider POST and produces no preview. First and last visible text times, TTFT and TPOT are null. A `text/event-stream` reply continues to publish visible text before completion.

The controlled runtime settles provider usage before inspecting a final answer or executing tools. Refusal, output limits, invalid terminal states and empty final text end the step. The encrypted receipt preserves the failure for recovery. Older receipts are checked against their stored finish reason, tool calls and text. A complete JSON envelope with an invalid choice can still establish its charge through independently validated usage. Incomplete envelopes keep the conservative reservation.

The event buffer is a read-only projection of authorized research activity. Existing research dispatch, model/tool budgets, frozen source authority, receipt acceptance and publication retain their decisions. Strategy application, channel publication and real/paper ledger writers keep their existing authority.

```mermaid
flowchart LR
  Post[Explicit question POST] --> Council[Council / workflow]
  Council --> Runtime[Durable model dispatch and budget reservation]
  Runtime --> Model[Incremental model transport]
  Model --> Projection[Allowlisted public text projection]
  Projection --> Buffer[Owner/session/revision event buffer]
  Council -->|Sanitized task progress| Buffer
  Buffer --> Read[Authenticated SSE replay GET]
  Read --> UI[Escaped provisional text and saved state]
  Model --> Receipt[Existing response receipt / usage settlement]
  Receipt --> Validate[Existing validation and publication fences]
  Validate --> UI
```

## Tests

`council-stream.integration.spec.ts` uses the standard `COUNCIL_TEST_DATABASE_URL`, requires a disposable database whose name contains `test`, and initializes the repository fresh schema in a random isolated schema. It removes that schema after testing. `runtime-loop.spec.ts` uses the standard `RESEARCH_TEST_DATABASE_URL` with the same test-database requirement. Missing test database configuration fails the integration test rather than silently skipping it.

Focused coverage includes SDK delta-before-finish, UTF8/CRLF splits, preserved cache/reasoning metadata, no replay dispatch, conservative unknown settlement, current revision/owner/deletion isolation, concurrent seq allocation, bounded batch writes, login metadata, authenticated client cursor forwarding, React first-text rendering, replay deduplication and stale-session cleanup.


## Browser smoke and team commission view

The normal team history route `/teams/:id?panel=history&commissionId=…` subscribes
to its owned commission's research session. `TeamCommissionProgress` renders public
progress and escaped unverified text; saved-state snapshots invalidate only that
team's commission detail and history queries. Existing delivery cards render the
canonical accepted result. While a session is attached, the detail query retains a
30-second reconciliation fallback for commission settlement that completes after
the research stream. No subscription calls a dispatch or recovery command.

After `npm run build:client`, run:

```sh
node scripts/ui-probe/research-streaming-browser.cjs
```

Optional `--dist <compiled-client-directory>` and `--output <artifact-directory>`
select an existing build and local output. The smoke serves the real SPA on an
ephemeral loopback port using fictional in-memory data and mocked Bearer auth.
It enters `/research`, explicitly sends one question, and separately opens the
normal team commission history route. Both journeys assert first text painted
before completion, UTF-8 and CRLF split across real HTTP writes, cursor-preserving
reconnect, duplicate-event rejection, one canonical result, and no additional
POST commands. All off-origin requests are blocked. `result.json` and screenshots
are written under `output/playwright/research-streaming/` by default; they are
local artifacts, not a provider or backend-authentication certification.


## Shared gateway admission and billing

`AiSdkModelAdapter.stream` and LlmService use the same provider gateway. Admission
is held through response-body consumption and aborted-body cleanup, rather than
being released when headers arrive. Proven pre-execution HTTP rejections can
back off and re-enter admission; no SDK-owned retry is enabled. Cancellation,
consumer authority failure and any error after an accepted stream body starts
remain unknown and cannot authorize retry or fallback, even if a late error
happens to carry a preconnect-style code.

`queueMs` measures actual time spent awaiting provider admission. `retryCount`
counts gateway attempts and is carried into the durable model-attempt observation.
TTFT starts at the actual transport dispatch after queue admission. Streaming uses
the same stable prompt/cache hints, explicit strict Zod contract and final local
validation as nonstream calls. Read-cache, cache-creation and reasoning usage remain
in encrypted runtime receipts and budget settlement. A missing cache-creation
price remains unknown; it is never silently charged as a free or ordinary-input
write. Tool-call deltas remain SDK-parsed inputs to the controlled runtime; the SDK
does not execute tools. Browser reconnect remains a read-only journal operation.

`gateway-stream.spec.ts` covers shared admission contention across both transports,
held-open bodies, safe retry counts, strict schema streaming, preserved cache/tool
metadata, cancellation/circuit behavior and misleading midstream socket codes.
The runtime-loop integration suite also exercises real streamed SDK responses,
tool receipts, PostgreSQL budget settlement and accepted replay without rebilling.


## Event-first delivery and snapshot compensation

The event loop emits authorized replay frames before awaiting a complete conversation
hydrate. Text-only batches do not trigger hydrate. A full snapshot is read only for
the initial state, a session status/revision/update, public progress or reset, a replay
gap, or the 15-second reconciliation fallback. Idle heartbeat iterations perform one
indexed event/state query and emit only a comment. Source/team authorization is
rechecked before each private data batch or snapshot, so revocation prevents further
body output even if the opening subscription was authorized.

Terminal sessions drain remaining replay batches without inter-batch sleeps before
one canonical snapshot and closure. A missing range or cursor ahead of retained
history emits an explicit reset cursor and retrieves the canonical state rather
than replaying an incomplete suffix or restarting inference. The low-frequency
snapshot also compensates saved messages that lack an event or session update.
`council-stream.delivery.spec.ts` verifies these behaviors using the standard isolated
Council test database, including blocked hydrate, idle reads, revocation and terminal
buffers larger than a single event page.

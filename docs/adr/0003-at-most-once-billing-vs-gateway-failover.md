# ADR 0003: At-most-once billing versus gateway failover

Status: accepted for implementation on the Wave 2 Track 2 branch; integration and release are maintainer-owned.

## Context

A completion can finish at the provider after our socket times out or is aborted.
Sending it again, including to a different model, can create another charge and
another answer. A retry loop cannot establish whether the first inference ran.
Availability therefore cannot take priority over an uncertain paid side effect.

## Decision

`LlmService` and `AiSdkModelAdapter` use the process-shared provider bulkhead,
token bucket, three-state circuit breaker, Retry-After parser and full-jitter
backoff in `research-core/gateway-resilience.ts`. SDK automatic retries remain
zero. A provider is keyed by endpoint origin, so connection aliases cannot bypass
its circuit or concurrency limit. Defaults are eight concurrent requests, a
twenty-request burst, ten requests per second, five failures to open, and a
thirty-second cooldown. One half-open probe may run; unrelated older completions
cannot close its circuit or admit a second probe. Limits apply per process, not
as a distributed quota; persistent owner budgets remain authoritative.

| Evidence | Accounting | Retry/fallback |
| --- | --- | --- |
| Local open circuit or cancellation while queued | No reservation or transport | Open circuit may select an authorized fallback; cancellation stops |
| DNS failure / connection refused before a connection exists | Settle the individual reservation with confirmed zero usage | Bounded retry or explicitly authorized fallback |
| Explicit 429/502/503/504 rejection without completion or usage evidence | Confirmed zero for that attempt | Bounded retry, honoring Retry-After, or authorized fallback |
| Authentication / malformed request rejection | Confirmed zero only when no inference evidence exists | Stop; do not hide configuration failures with fallback |
| Timeout, reset, write failure, post-dispatch abort, other ambiguous transport failure | `failed_unknown`; retain the reservation ceiling | Never resend or fallback |
| Error HTTP status containing completion/usage evidence | `failed_unknown` | Never resend or fallback |
| Complete response with invalid structure | Settle the completed inference using reported usage | No transport retry; only an authorized non-team field repair may run |
| Accounting or dispatch guard failure | Preserve the ledger's authoritative state | Never resend or fallback |

Every actual standard transport attempt obtains its own reservation. Retry and
fallback attempts share the original task ID and finite call/token limits.
Only proven pre-execution rejections release a charge; the presence of an error
status alone cannot override completion evidence. HTTP status based rejection
classification relies on the configured compatible gateway honoring that contract;
the application cannot prove a dishonest provider's invoice. Transport exceptions
are sanitized before being exposed and do not expose credentials or private bodies.

Fallback is an explicit server-owned `fallbackConnectionIds` allowlist in
`LlmCallOptions`, resolved through the same owner's saved Settings connections.
It does not scan other owners' connections, substitute the environment key, or
silently replace a frozen team executor. A strict-schema request cannot fall
back to a model without that capability. Every selected model is independently
reserved through `LlmBudgetService`, preserving its input/output limits.
Existing pinned Council callers do not opt into fallback. Runtime model steps
also retain their frozen connection/model; SDK transport retry cannot change it.

## Structured output and repair

Zod owns the model shape. `structured-output.ts` exports it to JSON Schema and
uses that same schema to validate the complete JSON document. It never extracts
an object greedily from prose. Supported models use strict `json_schema`;
unsupported models use `json_object` plus a schema instruction included in the
budgeted messages. Optional object fields use required nullable wire sentinels
for strict providers and are restored before local validation. Domain checks
such as evidence ownership, pinned skill hashes, DAG validity and final
publication authority remain with their business owners.

`structuredOutput.repair: true` authorizes at most one new generation only after
a completed, known-usage response from a non-strict provider has only identifiable
field-level validation failures. Every Zod issue must have a nonempty field path;
syntax errors, root-level constraints/types and mixed root/field failures do not
authorize a new generation. The original response and measured charge remain
available for local recovery in each of those cases.
Both generations are charged, share the task budget, and preserve private
response receipts before validation. A repair uses a distinct `:json-repair`
purpose. Field paths and Zod issue codes form the diagnostics; no private
values enter telemetry. A strict-provider violation, unknown usage, cancellation,
budget denial, receipt persistence failure or an invalid second answer stops.
Legacy untyped JSON calls never implicitly authorize a repair.

Paid team work and reviews always disable gateway schema repair, even for a
valid JSON document with a wrong field type such as `accepted: "yes"`. Their
commission state machine owns user-authorized `retry_work` / `retry_review` and
its finite paid revision allowance. An invalid answer preserves the first raw
receipt and that inference's measured fee. Status checks and local reparsing
cannot spend another call; an exhausted allowance denies an explicitly requested
paid retry as well. Non-team callers may still explicitly authorize the bounded
field-level repair above.

Production schema callers include workflow work/review, report-section revisions
and team blueprint proposals. `validateDelivery` consumes the same structural
schema and then checks source/pin/date semantics. Team summary execution plans
are the only API summary compatibility exception, because their extensible
`executionPlan` is consumed by `readModelExecutionPlan` and cannot be represented
by a lossless closed schema. Ordinary non-team summaries use the full
`researchDeliverySchema` and strict response format on capable models. The team summary prompt
uses the generated core delivery schema, while its execution plan still goes
through `readModelExecutionPlan`. It is not forced into a closed schema that
would silently remove proposed strategy fields. Blueprint semantic repair remains
owned by the planner and is not compounded with gateway schema repair.

## Cancellation and observation

`LlmCallOptions.signal` reaches Axios. `gatewayCancellation` also polls an existing
`shouldContinue` guard every 250ms while queued, backing off or in flight; guard
calls are coalesced, and a false result or guard failure aborts transport. The
HTTP adapter listens to request abort and premature response close, not ordinary
request-body completion. Blueprint proposals use it on the production route.
Durable Council requests use their existing revision/status continuation guards;
a subscriber disconnect does not cancel a durable job that must survive it.

`model-attempt` carries measured `queueMs`, `guardMs`, `assembleMs`, `retryCount`,
`totalMs` and `cachedInputTokens`. Queue covers provider admission; guard covers
continuation and reservation/dispatch checks; assembly covers request body and
output-limit construction; total ends at the transport response/failure boundary, before accounting. Callback
`onGatewayTiming` exposes the same measurements and cannot change execution if
an observer throws. TTFT/TPOT are not invented for nonstream requests. Cached
tokens are null unless the provider reports a valid count within known input
usage. The B3 owner supplies storage/filter/aggregation support.

Each decoded answer, including each repair, emits `model-schema-validation`,
`kind: task`, with provider and actual reported model (`unreported` if absent),
all token counts null, and completed/failed status. Failure carries
`LLM_INVALID_JSON`. These spans provide the validation denominator without
double counting paid tokens. Parent/run IDs point to the actual attempt.

## Consequences and verification

Ambiguous failures reduce availability deliberately. Abort stops local waiting;
it cannot promise that the provider stopped inference or that no charge occurred.
Process-local limits are not cross-worker quotas, and a fallback chain is not a
permission to change a frozen executor. Live provider behavior and invoices are
not verified by offline tests.

Focused tests exercise real Zod/SDK/Axios code with fake provider transports,
ledger doubles, cancellation signals and deterministic circuit clocks. The
Track 1 registry is imported directly as `../llm-budget/model-registry`;
`gpt-4.1` exercises its known strict-schema capability and an unknown model
exercises the conservative JSON-mode path. No registry monkeypatch is used.
Gateway tests require the real Track 1 module in the checkout.

The HTTP budget tests explicitly distinguish a 503 carrying completion or usage
evidence (one send, retain unknown cost) from an output-free pre-execution 503
(bounded retry, zero release for that rejection). A successful retry without
provider usage retains its reserved charge and reports usage unknown.

Strict wire export removes Zod default annotations, maps literals to enum,
requires every object key, and uses nullable sentinels for optional keys. Local
Zod parsing retains the original defaults, refinements and domain semantics.
Unsupported roots, open maps, tuples or unsupported schema-composition keywords
fail before a paid transport rather than being silently weakened. Offline
contract checks do not establish live provider acceptance or invoice behavior.


## Streaming receipt boundary

The SDK incremental transport uses the same provider semaphore and circuit as the
ordinary completion gateway. A successful status and the first public delta do
not release admission. The lease is finalized only after the body is consumed or
the active transport is aborted. Pre-execution error bodies are bounded and
examined under the slot before a retry is authorized. Aborts, consumer-authority
failures and errors after a successful response has begun never authorize a second
send or fallback, including misleading late DNS-style error codes.

Gateway retries remain outside the SDK (`maxRetries: 0`). Queue duration and retry
count are captured from actual admission/attempts, not inferred from model output.
The durable model step retains one paid reservation across proven unbilled SDK
rejections. Completed tool and model receipts are replayed locally; accepted replay
does not regenerate, repeat a tool read or add another budget charge.
Schema-derived prompt instructions use a compact shape rather than duplicating
the full wire schema's metadata in the input context. The valuation task uses a
specific schema that retains its metric/multiples for the server calculator.
Raw team receipts record the schema name and strict-wire null mode; local
recovery uses the same decoder, preserving the no-replay boundary across a crash.
New API team summary receipts additionally persist the server-owned marker
`parserVersion: complete-json@1` before decoding. Summary delivery remains extensible, so this
version uses `decodeStructured` without a closed schema on both initial decode
and local recovery. It accepts a complete JSON document or complete JSON fence,
never an object extracted from surrounding prose. Recovery rechecks the stored
original text even when a derived `data` value exists. Unknown parser versions
fail closed. Old unversioned receipts retain their historical data/extraction
behavior; existing schema-tagged receipts keep their schema and strict-wire mode.
The marker is server-owned receipt metadata, not model-supplied diagnostics;
field diagnostics remain bounded to 12 paths and issue codes without values.

Retry-After waits retain a deadline and split durations above Node's signed
32-bit timer range into bounded chunks. Saturated concurrency uses 50ms waits
rather than 1ms polling when tokens are already available. Controlled-clock
tests inspect actual scheduled delays and abort long waits without real sleeping.

Both HTTP transports use `gateway-response.ts` before releasing any error
reservation, including deterministic 4xx. Only complete recognized admission
JSON is eligible; SSE, HTML, truncated JSON, usage/output and unknown fields
retain unknown cost and cannot retry or fail over. HTTP 429 is neutral to the
shared provider circuit so one credential's quota cannot block other owners;
provider concurrency/rate admission remains shared and 5xx still trips it.

Successful inference is settled and its private receipt saved before a final
signal/continuation check. Cancellation during either asynchronous boundary
blocks delivery without discarding the real charge or replaying inference.
Filtered/refused, missing and unknown finish reasons reject even valid JSON,
retain known usage and never enter schema repair. Only `stop` permits ordinary
text/JSON success (`length` retains its distinct output-limit failure).
Private receipts also persist the terminal error code so recovery cannot turn a
filtered but syntactically valid JSON response into an accepted delivery.

Prompt contracts keep the full Zod-derived shape. Summary, batch-review and
valuation instructions describe investment/evidence semantics only; they do not
repeat JSON field trees or enums. This retains the 6000-token gate and complete
short handoff facts without creating a second source of structural truth.

Long derived prompt shapes use explicit primitive aliases and compact object
notation while retaining the entire schema tree. These aliases affect only the
prompt description; strict response_format exports the complete provider schema.

Work kinds select derived contracts: core work keeps its optional public details;
valuation extends core work with its calculator scenario; summary extends core
work with the full thesis/stance contract. No summary fields are copied into
ordinary business prompts. Delivery acceptance remains a compatible superset,
and saved legacy research_delivery receipts keep the original decoder; new core
work receipts explicitly record research_work_delivery.

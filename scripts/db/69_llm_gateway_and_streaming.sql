ALTER TABLE llm_budget_usage
  ADD COLUMN IF NOT EXISTS cached_input_tokens integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS reasoning_tokens integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS cost_usd numeric(18,8),
  ADD COLUMN IF NOT EXISTS input_rate numeric(18,8),
  ADD COLUMN IF NOT EXISTS cached_input_rate numeric(18,8),
  ADD COLUMN IF NOT EXISTS output_rate numeric(18,8);
CREATE INDEX IF NOT EXISTS llm_budget_usage_owner_reserved
  ON llm_budget_usage(owner, created_at) WHERE status = 'reserved';
CREATE INDEX IF NOT EXISTS agent_runtime_steps_budget_id ON agent_runtime_steps(budget_id);
-- Legacy rate/cost NULL means unknown; never reprice historical rows with today's defaults.

ALTER TABLE telemetry_spans
  ADD COLUMN IF NOT EXISTS queue_ms double precision CHECK (queue_ms >= 0),
  ADD COLUMN IF NOT EXISTS guard_ms double precision CHECK (guard_ms >= 0),
  ADD COLUMN IF NOT EXISTS assemble_ms double precision CHECK (assemble_ms >= 0),
  ADD COLUMN IF NOT EXISTS ttft_ms double precision CHECK (ttft_ms >= 0),
  ADD COLUMN IF NOT EXISTS tpot_ms double precision CHECK (tpot_ms >= 0),
  ADD COLUMN IF NOT EXISTS total_ms double precision CHECK (total_ms >= 0),
  ADD COLUMN IF NOT EXISTS cached_input_tokens integer CHECK (cached_input_tokens >= 0),
  ADD COLUMN IF NOT EXISTS retry_count integer CHECK (retry_count >= 0),
  ADD COLUMN IF NOT EXISTS prompt_version text;

CREATE TABLE IF NOT EXISTS council_stream_events (
  session_id uuid NOT NULL REFERENCES council_sessions(id) ON DELETE CASCADE,
  seq bigint NOT NULL CHECK (seq > 0),
  owner text NOT NULL,
  revision integer NOT NULL,
  event_type text NOT NULL CHECK (event_type IN ('text_delta', 'progress', 'reset')),
  payload jsonb NOT NULL,
  PRIMARY KEY (session_id, seq)
);

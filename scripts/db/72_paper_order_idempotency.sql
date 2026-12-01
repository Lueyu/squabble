-- Idempotent paper orders: a client (or an MCP agent) may retry a request whose
-- response was lost. The key is scoped to its owner so two users can never
-- collide, and is unique only when present (manual orders have no key).
ALTER TABLE paper_orders ADD COLUMN IF NOT EXISTS idempotency_key varchar(128);

CREATE UNIQUE INDEX IF NOT EXISTS paper_orders_owner_idempotency_idx
  ON paper_orders (owner, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

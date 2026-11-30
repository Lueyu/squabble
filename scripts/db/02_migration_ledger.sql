-- 02_migration_ledger.sql
-- Startup migration ledger. Runs before the seeded schema files on a brand-new
-- Docker volume so their bookkeeping rows always have a table to land in.
-- Existing volumes skip the entrypoint entirely; the startup runner creates and
-- extends this table itself (see server/common/platform/migration-runner.ts).
CREATE TABLE IF NOT EXISTS squabble_migrations (
  name text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
);
ALTER TABLE squabble_migrations ADD COLUMN IF NOT EXISTS checksum text;
ALTER TABLE squabble_migrations ADD COLUMN IF NOT EXISTS applied_by text;
ALTER TABLE squabble_migrations ADD COLUMN IF NOT EXISTS duration_ms integer;

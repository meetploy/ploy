-- timer_entry keeps fired entries, so it can be large. Create the index in
-- production before the migration runs, outside a transaction:
--   CREATE INDEX CONCURRENTLY "timer_entry_pending_owner_idx" ON "timer_entry" (coalesce("source_project_id", "timer_id"),"scheduled_time") WHERE "status" = 'pending';
-- Then check that it is valid:
--   SELECT indisvalid FROM pg_index WHERE indexrelid = to_regclass('timer_entry_pending_owner_idx');
-- False means that it is still being built, or that the build was interrupted.
-- Postgres never uses an interrupted one. Remove it and create it again:
--   DROP INDEX CONCURRENTLY "timer_entry_pending_owner_idx";
-- The migration stops with an error, and changes nothing, while it is not valid.
DO $$ BEGIN
	IF EXISTS (SELECT FROM pg_index WHERE indexrelid = to_regclass('timer_entry_pending_owner_idx') AND NOT indisvalid) THEN
		RAISE EXCEPTION 'Index timer_entry_pending_owner_idx is not valid. If it is still being built, wait for it. Otherwise run DROP INDEX CONCURRENTLY timer_entry_pending_owner_idx, then migrate again.';
	END IF;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "timer_entry_pending_owner_idx" ON "timer_entry" (coalesce("source_project_id", "timer_id"),"scheduled_time") WHERE "status" = 'pending';

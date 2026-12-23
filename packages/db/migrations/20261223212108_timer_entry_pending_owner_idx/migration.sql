-- timer_entry keeps fired entries, so it can be large. Create the index in
-- production before the migration runs, outside a transaction:
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS "timer_entry_pending_owner_idx" ON "timer_entry" (coalesce("source_project_id", "timer_id"),"scheduled_time") WHERE "status" = 'pending';
CREATE INDEX IF NOT EXISTS "timer_entry_pending_owner_idx" ON "timer_entry" (coalesce("source_project_id", "timer_id"),"scheduled_time") WHERE "status" = 'pending';

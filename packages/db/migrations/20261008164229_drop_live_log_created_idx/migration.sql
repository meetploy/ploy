-- For a high-throughput database, run this outside a transaction before deploying:
-- CREATE INDEX CONCURRENTLY "live_log_deployment_id_created_at_idx" ON "live_log" ("deployment_id", "created_at");
CREATE INDEX IF NOT EXISTS "live_log_deployment_id_created_at_idx" ON "live_log" ("deployment_id", "created_at");--> statement-breakpoint
DROP INDEX "live_log_created_at_idx";

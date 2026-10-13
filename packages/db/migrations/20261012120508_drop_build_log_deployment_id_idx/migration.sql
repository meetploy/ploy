-- For a high-throughput database, run this outside a transaction before deploying:
-- CREATE INDEX CONCURRENTLY "build_log_deployment_id_id_idx" ON "build_log" ("deployment_id","id");
CREATE INDEX IF NOT EXISTS "build_log_deployment_id_id_idx" ON "build_log" ("deployment_id","id");--> statement-breakpoint
DROP INDEX "build_log_deployment_id_idx";--> statement-breakpoint
ALTER TABLE "deployment_migration" ADD COLUMN "logs" jsonb DEFAULT '[]' NOT NULL;

ALTER TABLE "organization" ADD COLUMN "log_retention_days" integer;--> statement-breakpoint
-- db_usage_log is a large table. The index was pre-created in production with
-- infra's scripts/ploy_db_job.py, outside a transaction:
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS "db_usage_log_organization_id_created_at_idx" ON "db_usage_log" ("organization_id","created_at");
CREATE INDEX IF NOT EXISTS "db_usage_log_organization_id_created_at_idx" ON "db_usage_log" ("organization_id","created_at");

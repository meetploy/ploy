-- request_log, live_log and db_usage_log are large tables. Plain CREATE INDEX
-- and DROP INDEX take locks that block log ingest while they wait. Before
-- deploying, run these outside a transaction:
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS "db_usage_log_organization_id_created_at_idx" ON "db_usage_log" ("organization_id","created_at");
-- DROP INDEX CONCURRENTLY IF EXISTS "db_usage_log_organization_id_idx";
-- DROP INDEX CONCURRENTLY IF EXISTS "db_usage_log_database_id_idx";
-- DROP INDEX CONCURRENTLY IF EXISTS "db_usage_log_processed_at_idx";
-- DROP INDEX CONCURRENTLY IF EXISTS "db_usage_log_created_at_idx";
-- DROP INDEX CONCURRENTLY IF EXISTS "live_log_kind_idx";
-- DROP INDEX CONCURRENTLY IF EXISTS "request_log_created_at_idx";
-- DROP INDEX CONCURRENTLY IF EXISTS "request_log_timestamp_deployment_idx";
DROP INDEX IF EXISTS "db_usage_log_organization_id_idx";--> statement-breakpoint
DROP INDEX IF EXISTS "db_usage_log_database_id_idx";--> statement-breakpoint
DROP INDEX IF EXISTS "db_usage_log_processed_at_idx";--> statement-breakpoint
DROP INDEX IF EXISTS "db_usage_log_created_at_idx";--> statement-breakpoint
DROP INDEX IF EXISTS "live_log_kind_idx";--> statement-breakpoint
DROP INDEX IF EXISTS "request_log_created_at_idx";--> statement-breakpoint
DROP INDEX IF EXISTS "request_log_timestamp_deployment_idx";--> statement-breakpoint
ALTER TABLE "organization" ADD COLUMN "log_retention_days" integer;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "db_usage_log_organization_id_created_at_idx" ON "db_usage_log" ("organization_id","created_at");
-- These log tables are large and a plain DROP INDEX blocks writes while it
-- waits for its lock. All six were dropped in production beforehand with
-- infra's scripts/ploy_db_job.py, outside a transaction:
-- DROP INDEX CONCURRENTLY IF EXISTS "db_usage_log_organization_id_idx";
-- DROP INDEX CONCURRENTLY IF EXISTS "db_usage_log_database_id_idx";
-- DROP INDEX CONCURRENTLY IF EXISTS "db_usage_log_processed_at_idx";
-- DROP INDEX CONCURRENTLY IF EXISTS "db_usage_log_created_at_idx";
-- DROP INDEX CONCURRENTLY IF EXISTS "live_log_kind_idx";
-- DROP INDEX CONCURRENTLY IF EXISTS "request_log_created_at_idx";
DROP INDEX IF EXISTS "db_usage_log_organization_id_idx";--> statement-breakpoint
DROP INDEX IF EXISTS "db_usage_log_database_id_idx";--> statement-breakpoint
DROP INDEX IF EXISTS "db_usage_log_processed_at_idx";--> statement-breakpoint
DROP INDEX IF EXISTS "db_usage_log_created_at_idx";--> statement-breakpoint
DROP INDEX IF EXISTS "live_log_kind_idx";--> statement-breakpoint
DROP INDEX IF EXISTS "request_log_created_at_idx";
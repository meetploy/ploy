-- request_log, live_log and db_usage_log are large tables, and a plain DROP INDEX
-- takes an ACCESS EXCLUSIVE lock that blocks log ingest while it waits. Before
-- deploying, pre-drop the indexes without blocking writes, outside a transaction:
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
DROP INDEX IF EXISTS "request_log_timestamp_deployment_idx";
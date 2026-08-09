ALTER TABLE "build_log" DROP CONSTRAINT IF EXISTS "build_log_deployment_id_deployment_id_fk";
--> statement-breakpoint
ALTER TABLE "cron_execution" DROP CONSTRAINT IF EXISTS "cron_execution_project_cron_binding_id_project_cron_binding_id_fk";
--> statement-breakpoint
ALTER TABLE "cron_execution" DROP CONSTRAINT IF EXISTS "cron_execution_project_id_project_id_fk";
--> statement-breakpoint
ALTER TABLE "cron_execution" DROP CONSTRAINT IF EXISTS "cron_execution_organization_id_organization_id_fk";
--> statement-breakpoint
ALTER TABLE "db_usage_log" DROP CONSTRAINT IF EXISTS "db_usage_log_organization_id_organization_id_fk";
--> statement-breakpoint
ALTER TABLE "db_usage_log" DROP CONSTRAINT IF EXISTS "db_usage_log_database_id_database_id_fk";
--> statement-breakpoint
ALTER TABLE "internal_usage_log" DROP CONSTRAINT IF EXISTS "internal_usage_log_organization_id_organization_id_fk";
--> statement-breakpoint
ALTER TABLE "internal_usage_log" DROP CONSTRAINT IF EXISTS "internal_usage_log_project_id_project_id_fk";
--> statement-breakpoint
ALTER TABLE "internal_usage_log" DROP CONSTRAINT IF EXISTS "internal_usage_log_user_id_user_id_fk";
--> statement-breakpoint
ALTER TABLE "live_log" DROP CONSTRAINT IF EXISTS "live_log_deployment_id_deployment_id_fk";
--> statement-breakpoint
ALTER TABLE "project_analytics_hourly" DROP CONSTRAINT IF EXISTS "project_analytics_hourly_project_id_project_id_fk";
--> statement-breakpoint
ALTER TABLE "project_analytics_hourly" DROP CONSTRAINT IF EXISTS "project_analytics_hourly_deployment_id_deployment_id_fk";
--> statement-breakpoint
ALTER TABLE "query_insights_aggregate" DROP CONSTRAINT IF EXISTS "query_insights_aggregate_database_id_database_id_fk";
--> statement-breakpoint
ALTER TABLE "query_plan_sample" DROP CONSTRAINT IF EXISTS "query_plan_sample_database_id_database_id_fk";
--> statement-breakpoint
ALTER TABLE "queue_message" DROP CONSTRAINT IF EXISTS "queue_message_queue_id_queue_id_fk";
--> statement-breakpoint
ALTER TABLE "queue_message" DROP CONSTRAINT IF EXISTS "queue_message_source_project_id_project_id_fk";
--> statement-breakpoint
ALTER TABLE "queue_message_delivery" DROP CONSTRAINT IF EXISTS "queue_message_delivery_message_id_queue_message_id_fk";
--> statement-breakpoint
ALTER TABLE "queue_message_delivery" DROP CONSTRAINT IF EXISTS "queue_message_delivery_deployment_id_deployment_id_fk";
--> statement-breakpoint
ALTER TABLE "queue_usage_log" DROP CONSTRAINT IF EXISTS "queue_usage_log_organization_id_organization_id_fk";
--> statement-breakpoint
ALTER TABLE "queue_usage_log" DROP CONSTRAINT IF EXISTS "queue_usage_log_queue_id_queue_id_fk";
--> statement-breakpoint
ALTER TABLE "request_log" DROP CONSTRAINT IF EXISTS "request_log_deployment_id_deployment_id_fk";
--> statement-breakpoint
ALTER TABLE "timer_entry" DROP CONSTRAINT IF EXISTS "timer_entry_timer_id_timer_id_fk";
--> statement-breakpoint
ALTER TABLE "timer_entry" DROP CONSTRAINT IF EXISTS "timer_entry_organization_id_organization_id_fk";
--> statement-breakpoint
ALTER TABLE "workflow_execution" DROP CONSTRAINT IF EXISTS "workflow_execution_workflow_id_workflow_id_fk";
--> statement-breakpoint
ALTER TABLE "workflow_execution" DROP CONSTRAINT IF EXISTS "workflow_execution_source_project_id_project_id_fk";
--> statement-breakpoint
ALTER TABLE "workflow_step_execution" DROP CONSTRAINT IF EXISTS "workflow_step_execution_workflow_execution_id_workflow_execution_id_fk";
--> statement-breakpoint
ALTER TABLE "workflow_usage_log" DROP CONSTRAINT IF EXISTS "workflow_usage_log_organization_id_organization_id_fk";
--> statement-breakpoint
ALTER TABLE "workflow_usage_log" DROP CONSTRAINT IF EXISTS "workflow_usage_log_workflow_id_workflow_id_fk";
--> statement-breakpoint
DROP INDEX IF EXISTS "cron_execution_project_id_idx";--> statement-breakpoint
DROP INDEX IF EXISTS "cron_execution_binding_id_idx";--> statement-breakpoint
DROP INDEX IF EXISTS "cron_execution_organization_id_idx";--> statement-breakpoint
DROP INDEX IF EXISTS "cron_execution_status_idx";--> statement-breakpoint
DROP INDEX IF EXISTS "internal_usage_log_project_id_idx";--> statement-breakpoint
DROP INDEX IF EXISTS "queue_message_source_project_id_idx";--> statement-breakpoint
DROP INDEX IF EXISTS "queue_message_delivery_deployment_id_idx";--> statement-breakpoint
DROP INDEX IF EXISTS "workflow_execution_source_project_id_idx";--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "cron_execution_binding_triggered_at_idx" ON "cron_execution" USING btree ("project_cron_binding_id","triggered_at" DESC NULLS LAST);--> statement-breakpoint
ALTER TABLE "cron_execution" DROP COLUMN IF EXISTS "project_id";--> statement-breakpoint
ALTER TABLE "cron_execution" DROP COLUMN IF EXISTS "organization_id";--> statement-breakpoint
ALTER TABLE "timer_entry" DROP COLUMN IF EXISTS "organization_id";
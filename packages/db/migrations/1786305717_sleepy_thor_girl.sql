ALTER TABLE "build_log" DROP CONSTRAINT "build_log_deployment_id_deployment_id_fk";
--> statement-breakpoint
ALTER TABLE "cron_execution" DROP CONSTRAINT "cron_execution_project_cron_binding_id_project_cron_binding_id_fk";
--> statement-breakpoint
ALTER TABLE "cron_execution" DROP CONSTRAINT "cron_execution_project_id_project_id_fk";
--> statement-breakpoint
ALTER TABLE "cron_execution" DROP CONSTRAINT "cron_execution_organization_id_organization_id_fk";
--> statement-breakpoint
ALTER TABLE "db_usage_log" DROP CONSTRAINT "db_usage_log_organization_id_organization_id_fk";
--> statement-breakpoint
ALTER TABLE "db_usage_log" DROP CONSTRAINT "db_usage_log_database_id_database_id_fk";
--> statement-breakpoint
ALTER TABLE "internal_usage_log" DROP CONSTRAINT "internal_usage_log_organization_id_organization_id_fk";
--> statement-breakpoint
ALTER TABLE "internal_usage_log" DROP CONSTRAINT "internal_usage_log_project_id_project_id_fk";
--> statement-breakpoint
ALTER TABLE "internal_usage_log" DROP CONSTRAINT "internal_usage_log_user_id_user_id_fk";
--> statement-breakpoint
ALTER TABLE "live_log" DROP CONSTRAINT "live_log_deployment_id_deployment_id_fk";
--> statement-breakpoint
ALTER TABLE "project_analytics_hourly" DROP CONSTRAINT "project_analytics_hourly_project_id_project_id_fk";
--> statement-breakpoint
ALTER TABLE "project_analytics_hourly" DROP CONSTRAINT "project_analytics_hourly_deployment_id_deployment_id_fk";
--> statement-breakpoint
ALTER TABLE "query_insights_aggregate" DROP CONSTRAINT "query_insights_aggregate_database_id_database_id_fk";
--> statement-breakpoint
ALTER TABLE "query_plan_sample" DROP CONSTRAINT "query_plan_sample_database_id_database_id_fk";
--> statement-breakpoint
ALTER TABLE "queue_message" DROP CONSTRAINT "queue_message_queue_id_queue_id_fk";
--> statement-breakpoint
ALTER TABLE "queue_message" DROP CONSTRAINT "queue_message_source_project_id_project_id_fk";
--> statement-breakpoint
ALTER TABLE "queue_message_delivery" DROP CONSTRAINT "queue_message_delivery_message_id_queue_message_id_fk";
--> statement-breakpoint
ALTER TABLE "queue_message_delivery" DROP CONSTRAINT "queue_message_delivery_deployment_id_deployment_id_fk";
--> statement-breakpoint
ALTER TABLE "queue_usage_log" DROP CONSTRAINT "queue_usage_log_organization_id_organization_id_fk";
--> statement-breakpoint
ALTER TABLE "queue_usage_log" DROP CONSTRAINT "queue_usage_log_queue_id_queue_id_fk";
--> statement-breakpoint
ALTER TABLE "request_log" DROP CONSTRAINT "request_log_deployment_id_deployment_id_fk";
--> statement-breakpoint
ALTER TABLE "timer_entry" DROP CONSTRAINT "timer_entry_timer_id_timer_id_fk";
--> statement-breakpoint
ALTER TABLE "timer_entry" DROP CONSTRAINT "timer_entry_organization_id_organization_id_fk";
--> statement-breakpoint
ALTER TABLE "workflow_execution" DROP CONSTRAINT "workflow_execution_workflow_id_workflow_id_fk";
--> statement-breakpoint
ALTER TABLE "workflow_execution" DROP CONSTRAINT "workflow_execution_source_project_id_project_id_fk";
--> statement-breakpoint
ALTER TABLE "workflow_step_execution" DROP CONSTRAINT "workflow_step_execution_workflow_execution_id_workflow_execution_id_fk";
--> statement-breakpoint
ALTER TABLE "workflow_usage_log" DROP CONSTRAINT "workflow_usage_log_organization_id_organization_id_fk";
--> statement-breakpoint
ALTER TABLE "workflow_usage_log" DROP CONSTRAINT "workflow_usage_log_workflow_id_workflow_id_fk";
--> statement-breakpoint
DROP INDEX "cron_execution_project_id_idx";--> statement-breakpoint
DROP INDEX "cron_execution_binding_id_idx";--> statement-breakpoint
DROP INDEX "cron_execution_organization_id_idx";--> statement-breakpoint
DROP INDEX "cron_execution_status_idx";--> statement-breakpoint
CREATE INDEX "cron_execution_binding_triggered_at_idx" ON "cron_execution" USING btree ("project_cron_binding_id","triggered_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "dns_record_project_id_idx" ON "dns_record" USING btree ("project_id");--> statement-breakpoint
ALTER TABLE "cron_execution" DROP COLUMN "project_id";--> statement-breakpoint
ALTER TABLE "cron_execution" DROP COLUMN "organization_id";--> statement-breakpoint
ALTER TABLE "timer_entry" DROP COLUMN "organization_id";
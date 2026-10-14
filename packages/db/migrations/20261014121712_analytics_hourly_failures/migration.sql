ALTER TABLE "project_analytics_hourly" ADD COLUMN "failed_requests" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "project_analytics_hourly" ADD COLUMN "failed_cpu_limit" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "project_analytics_hourly" ADD COLUMN "failed_memory_limit" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "project_analytics_hourly" ADD COLUMN "failed_exception" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "project_analytics_hourly" ADD COLUMN "failed_timeout" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "project_analytics_hourly" ADD COLUMN "failed_application" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "project_analytics_hourly" ADD COLUMN "failed_platform" integer DEFAULT 0 NOT NULL;
ALTER TABLE "project_analytics_hourly" ADD COLUMN "timed_requests" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "project_analytics_hourly" ADD COLUMN "sum_cpu_time" real DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "project_analytics_hourly" ADD COLUMN "max_cpu_time" real;
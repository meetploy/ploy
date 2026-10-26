ALTER TABLE "organization" ADD COLUMN "usage_cpu_ms" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "organization" ADD COLUMN "usage_period_start" timestamp;--> statement-breakpoint
ALTER TABLE "organization" ADD COLUMN "usage_limited_at" timestamp;--> statement-breakpoint
ALTER TABLE "workflow_execution" ADD COLUMN "resume_at" timestamp;
ALTER TABLE "organization" ADD COLUMN "usage_cpu_ms" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "organization" ADD COLUMN "usage_period_start" timestamp;--> statement-breakpoint
ALTER TABLE "organization" ADD COLUMN "usage_limited_at" timestamp;--> statement-breakpoint
ALTER TABLE "workflow_execution" ADD COLUMN "resume_at" timestamp;--> statement-breakpoint
ALTER TABLE "workflow_execution" ADD COLUMN "dispatched_at" timestamp;--> statement-breakpoint
-- queue_message is a large table. Before deploying, pre-create the index without
-- blocking writes, outside a transaction:
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS "queue_message_claim_idx" ON "queue_message" ("status","queue_id","source_project_id","visible_at");
CREATE INDEX IF NOT EXISTS "queue_message_claim_idx" ON "queue_message" ("status","queue_id","source_project_id","visible_at");
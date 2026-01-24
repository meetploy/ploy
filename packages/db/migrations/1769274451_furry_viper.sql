ALTER TABLE "deployment_log" ALTER COLUMN "message" SET DATA TYPE jsonb USING message::jsonb;--> statement-breakpoint
ALTER TABLE "db_usage_log" ADD COLUMN "insights_processed_at" timestamp;--> statement-breakpoint
CREATE INDEX "db_usage_log_insights_processed_at_idx" ON "db_usage_log" USING btree ("insights_processed_at");

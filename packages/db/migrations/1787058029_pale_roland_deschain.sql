CREATE INDEX IF NOT EXISTS "db_usage_log_unbilled_created_at_idx" ON "db_usage_log" USING btree ("created_at") WHERE "db_usage_log"."billed_at" is null;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "internal_usage_log_unbilled_created_at_idx" ON "internal_usage_log" USING btree ("created_at") WHERE "internal_usage_log"."billed_at" is null;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "live_log_unbilled_created_at_idx" ON "live_log" USING btree ("created_at") WHERE "live_log"."billed_at" is null;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "request_log_unbilled_created_at_idx" ON "request_log" USING btree ("created_at") WHERE "request_log"."billed_at" is null;

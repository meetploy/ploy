CREATE TYPE "public"."live_log_kind" AS ENUM('standard', 'ai');--> statement-breakpoint
ALTER TABLE "live_log" ADD COLUMN "kind" "live_log_kind" DEFAULT 'standard' NOT NULL;--> statement-breakpoint
ALTER TABLE "live_log" ADD COLUMN "processed_at" timestamp;--> statement-breakpoint
ALTER TABLE "live_log" ADD COLUMN "price" text;--> statement-breakpoint
ALTER TABLE "organization" ADD COLUMN "credits" text DEFAULT '0' NOT NULL;--> statement-breakpoint
ALTER TABLE "request_log" ADD COLUMN "processed_at" timestamp;--> statement-breakpoint
CREATE INDEX "live_log_processed_at_idx" ON "live_log" USING btree ("processed_at");--> statement-breakpoint
CREATE INDEX "live_log_kind_idx" ON "live_log" USING btree ("kind");--> statement-breakpoint
CREATE INDEX "request_log_processed_at_idx" ON "request_log" USING btree ("processed_at");
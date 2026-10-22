ALTER TABLE "live_log" ADD COLUMN "trace_id" text;--> statement-breakpoint
ALTER TABLE "request_log" ADD COLUMN "trace_id" text;--> statement-breakpoint
CREATE INDEX "live_log_trace_id_idx" ON "live_log" USING btree ("trace_id");--> statement-breakpoint
CREATE INDEX "request_log_trace_id_idx" ON "request_log" USING btree ("trace_id");
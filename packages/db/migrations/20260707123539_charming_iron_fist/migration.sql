CREATE INDEX "deployment_status_created_at_idx" ON "deployment" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "live_log_deployment_id_timestamp_idx" ON "live_log" USING btree ("deployment_id","timestamp");--> statement-breakpoint
CREATE INDEX "request_log_deployment_id_timestamp_idx" ON "request_log" USING btree ("deployment_id","timestamp");--> statement-breakpoint
DROP INDEX "deployment_status_idx";--> statement-breakpoint
DROP INDEX "live_log_deployment_id_idx";--> statement-breakpoint
DROP INDEX "request_log_deployment_id_idx";--> statement-breakpoint
DROP INDEX "request_log_timestamp_idx";--> statement-breakpoint
DROP INDEX "request_log_method_idx";--> statement-breakpoint
DROP INDEX "request_log_visitor_hash_idx";

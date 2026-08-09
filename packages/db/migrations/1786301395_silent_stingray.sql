CREATE INDEX IF NOT EXISTS "dns_record_project_id_idx" ON "dns_record" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "internal_usage_log_project_id_idx" ON "internal_usage_log" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "queue_message_source_project_id_idx" ON "queue_message" USING btree ("source_project_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "queue_message_delivery_deployment_id_idx" ON "queue_message_delivery" USING btree ("deployment_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "workflow_execution_source_project_id_idx" ON "workflow_execution" USING btree ("source_project_id");

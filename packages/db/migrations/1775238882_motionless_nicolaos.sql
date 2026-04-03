ALTER TABLE "project_queue_binding" ADD COLUMN "batch_max_items" integer;--> statement-breakpoint
ALTER TABLE "project_queue_binding" ADD COLUMN "batch_max_wait_ms" integer;
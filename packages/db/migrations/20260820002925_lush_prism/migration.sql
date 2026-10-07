ALTER TABLE "queue_message" ADD COLUMN "source_deployment_id" text COLLATE "C";--> statement-breakpoint
ALTER TABLE "timer_entry" ADD COLUMN "source_project_id" text COLLATE "C";--> statement-breakpoint
ALTER TABLE "timer_entry" ADD COLUMN "source_deployment_id" text COLLATE "C";--> statement-breakpoint
ALTER TABLE "workflow_execution" ADD COLUMN "source_deployment_id" text COLLATE "C";
ALTER TABLE "queue_message" ADD COLUMN "deployment_host" text;--> statement-breakpoint
ALTER TABLE "workflow_execution" ADD COLUMN "deployment_host" text;
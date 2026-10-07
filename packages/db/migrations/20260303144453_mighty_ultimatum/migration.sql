ALTER TABLE "workflow_step_execution" ADD COLUMN "attempt" integer;--> statement-breakpoint
ALTER TABLE "workflow_step_execution" ADD COLUMN "max_retries" integer;
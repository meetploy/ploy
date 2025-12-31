CREATE TYPE "public"."queue_message_status" AS ENUM('pending', 'processing', 'acknowledged', 'failed', 'dead_letter');--> statement-breakpoint
CREATE TYPE "public"."workflow_execution_status" AS ENUM('pending', 'running', 'completed', 'failed', 'cancelled');--> statement-breakpoint
CREATE TYPE "public"."workflow_step_execution_status" AS ENUM('pending', 'running', 'completed', 'failed');--> statement-breakpoint
CREATE TABLE "queue_message" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"project_id" text NOT NULL,
	"queue_name" text NOT NULL,
	"payload" jsonb NOT NULL,
	"status" "queue_message_status" DEFAULT 'pending' NOT NULL,
	"visible_at" timestamp DEFAULT now() NOT NULL,
	"attempt" integer DEFAULT 0 NOT NULL,
	"max_attempts" integer DEFAULT 3 NOT NULL,
	"last_error" text,
	"acknowledged_at" timestamp,
	"dead_lettered_at" timestamp
);
--> statement-breakpoint
CREATE TABLE "queue_message_delivery" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"message_id" text NOT NULL,
	"deployment_id" text,
	"attempt" integer NOT NULL,
	"success" boolean,
	"duration_ms" integer,
	"error_message" text
);
--> statement-breakpoint
CREATE TABLE "workflow_execution" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"project_id" text NOT NULL,
	"workflow_name" text NOT NULL,
	"status" "workflow_execution_status" DEFAULT 'pending' NOT NULL,
	"step_order" jsonb NOT NULL,
	"current_step_index" integer DEFAULT 0 NOT NULL,
	"input" jsonb,
	"output" jsonb,
	"error_message" text,
	"started_at" timestamp,
	"completed_at" timestamp
);
--> statement-breakpoint
CREATE TABLE "workflow_step_execution" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"workflow_execution_id" text NOT NULL,
	"step_name" text NOT NULL,
	"step_index" integer NOT NULL,
	"status" "workflow_step_execution_status" DEFAULT 'pending' NOT NULL,
	"input" jsonb,
	"output" jsonb,
	"error_message" text,
	"duration_ms" integer,
	"started_at" timestamp,
	"completed_at" timestamp,
	"idempotency_key" text NOT NULL,
	CONSTRAINT "workflow_step_execution_idempotencyKey_unique" UNIQUE("idempotency_key")
);
--> statement-breakpoint
ALTER TABLE "project" ADD COLUMN "uses_queue" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "queue_message" ADD CONSTRAINT "queue_message_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "queue_message_delivery" ADD CONSTRAINT "queue_message_delivery_message_id_queue_message_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."queue_message"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "queue_message_delivery" ADD CONSTRAINT "queue_message_delivery_deployment_id_deployment_id_fk" FOREIGN KEY ("deployment_id") REFERENCES "public"."deployment"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_execution" ADD CONSTRAINT "workflow_execution_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_step_execution" ADD CONSTRAINT "workflow_step_execution_workflow_execution_id_workflow_execution_id_fk" FOREIGN KEY ("workflow_execution_id") REFERENCES "public"."workflow_execution"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "queue_message_project_id_idx" ON "queue_message" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "queue_message_project_queue_idx" ON "queue_message" USING btree ("project_id","queue_name");--> statement-breakpoint
CREATE INDEX "queue_message_status_visible_idx" ON "queue_message" USING btree ("status","visible_at");--> statement-breakpoint
CREATE INDEX "queue_message_created_at_idx" ON "queue_message" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "queue_message_delivery_message_idx" ON "queue_message_delivery" USING btree ("message_id");--> statement-breakpoint
CREATE INDEX "queue_message_delivery_created_at_idx" ON "queue_message_delivery" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "workflow_execution_project_idx" ON "workflow_execution" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "workflow_execution_status_idx" ON "workflow_execution" USING btree ("status");--> statement-breakpoint
CREATE INDEX "workflow_execution_created_at_idx" ON "workflow_execution" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "workflow_step_execution_exec_idx" ON "workflow_step_execution" USING btree ("workflow_execution_id");--> statement-breakpoint
CREATE INDEX "workflow_step_execution_status_idx" ON "workflow_step_execution" USING btree ("status");
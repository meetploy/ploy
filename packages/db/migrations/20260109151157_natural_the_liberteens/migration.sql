CREATE TYPE "public"."message_status" AS ENUM('pending', 'processing', 'acknowledged', 'failed', 'dead_letter');--> statement-breakpoint
CREATE TYPE "public"."workflow_execution_status" AS ENUM('pending', 'running', 'completed', 'failed', 'cancelled');--> statement-breakpoint
CREATE TYPE "public"."workflow_step_execution_status" AS ENUM('pending', 'running', 'completed', 'failed');--> statement-breakpoint
CREATE TABLE "project_queue_binding" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"project_id" text NOT NULL,
	"queue_id" text NOT NULL,
	"binding_name" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "project_workflow_binding" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"project_id" text NOT NULL,
	"workflow_id" text NOT NULL,
	"binding_name" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "queue" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"name" text NOT NULL,
	"organization_id" text NOT NULL,
	"max_attempts" integer DEFAULT 3 NOT NULL,
	"visibility_timeout_seconds" integer DEFAULT 30 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "queue_message" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"queue_id" text NOT NULL,
	"source_project_id" text,
	"deployment_host" text,
	"payload" jsonb NOT NULL,
	"status" "message_status" DEFAULT 'pending' NOT NULL,
	"visible_at" timestamp DEFAULT now() NOT NULL,
	"attempt" integer DEFAULT 0 NOT NULL,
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
CREATE TABLE "queue_usage_log" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"organization_id" text NOT NULL,
	"queue_id" text NOT NULL,
	"message_count" integer DEFAULT 0 NOT NULL,
	"price" text,
	"processed_at" timestamp,
	"metadata" jsonb
);
--> statement-breakpoint
CREATE TABLE "workflow" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"name" text NOT NULL,
	"organization_id" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "workflow_execution" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"workflow_id" text NOT NULL,
	"source_project_id" text,
	"workflow_name" text NOT NULL,
	"deployment_host" text,
	"status" "workflow_execution_status" DEFAULT 'pending' NOT NULL,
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
	"workflow_execution_id" text NOT NULL,
	"step_name" text NOT NULL,
	"step_index" integer NOT NULL,
	"status" "workflow_step_execution_status" DEFAULT 'pending' NOT NULL,
	"output" jsonb,
	"error_message" text,
	"duration_ms" integer,
	"idempotency_key" text NOT NULL,
	CONSTRAINT "workflow_step_execution_idempotencyKey_unique" UNIQUE("idempotency_key")
);
--> statement-breakpoint
CREATE TABLE "workflow_usage_log" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"organization_id" text NOT NULL,
	"workflow_id" text NOT NULL,
	"execution_count" integer DEFAULT 0 NOT NULL,
	"step_count" integer DEFAULT 0 NOT NULL,
	"price" text,
	"processed_at" timestamp,
	"metadata" jsonb
);
--> statement-breakpoint
ALTER TABLE "project_queue_binding" ADD CONSTRAINT "project_queue_binding_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_queue_binding" ADD CONSTRAINT "project_queue_binding_queue_id_queue_id_fk" FOREIGN KEY ("queue_id") REFERENCES "public"."queue"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_workflow_binding" ADD CONSTRAINT "project_workflow_binding_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_workflow_binding" ADD CONSTRAINT "project_workflow_binding_workflow_id_workflow_id_fk" FOREIGN KEY ("workflow_id") REFERENCES "public"."workflow"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "queue" ADD CONSTRAINT "queue_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "queue_message" ADD CONSTRAINT "queue_message_queue_id_queue_id_fk" FOREIGN KEY ("queue_id") REFERENCES "public"."queue"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "queue_message" ADD CONSTRAINT "queue_message_source_project_id_project_id_fk" FOREIGN KEY ("source_project_id") REFERENCES "public"."project"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "queue_message_delivery" ADD CONSTRAINT "queue_message_delivery_message_id_queue_message_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."queue_message"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "queue_message_delivery" ADD CONSTRAINT "queue_message_delivery_deployment_id_deployment_id_fk" FOREIGN KEY ("deployment_id") REFERENCES "public"."deployment"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "queue_usage_log" ADD CONSTRAINT "queue_usage_log_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "queue_usage_log" ADD CONSTRAINT "queue_usage_log_queue_id_queue_id_fk" FOREIGN KEY ("queue_id") REFERENCES "public"."queue"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow" ADD CONSTRAINT "workflow_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_execution" ADD CONSTRAINT "workflow_execution_workflow_id_workflow_id_fk" FOREIGN KEY ("workflow_id") REFERENCES "public"."workflow"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_execution" ADD CONSTRAINT "workflow_execution_source_project_id_project_id_fk" FOREIGN KEY ("source_project_id") REFERENCES "public"."project"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_step_execution" ADD CONSTRAINT "workflow_step_execution_workflow_execution_id_workflow_execution_id_fk" FOREIGN KEY ("workflow_execution_id") REFERENCES "public"."workflow_execution"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_usage_log" ADD CONSTRAINT "workflow_usage_log_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_usage_log" ADD CONSTRAINT "workflow_usage_log_workflow_id_workflow_id_fk" FOREIGN KEY ("workflow_id") REFERENCES "public"."workflow"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "project_queue_binding_project_id_idx" ON "project_queue_binding" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "project_queue_binding_queue_id_idx" ON "project_queue_binding" USING btree ("queue_id");--> statement-breakpoint
CREATE INDEX "project_queue_binding_project_binding_idx" ON "project_queue_binding" USING btree ("project_id","binding_name");--> statement-breakpoint
CREATE INDEX "project_workflow_binding_project_id_idx" ON "project_workflow_binding" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "project_workflow_binding_workflow_id_idx" ON "project_workflow_binding" USING btree ("workflow_id");--> statement-breakpoint
CREATE INDEX "project_workflow_binding_project_binding_idx" ON "project_workflow_binding" USING btree ("project_id","binding_name");--> statement-breakpoint
CREATE INDEX "queue_organization_id_idx" ON "queue" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "queue_org_name_idx" ON "queue" USING btree ("organization_id","name");--> statement-breakpoint
CREATE INDEX "queue_message_queue_idx" ON "queue_message" USING btree ("queue_id");--> statement-breakpoint
CREATE INDEX "queue_message_status_visible_idx" ON "queue_message" USING btree ("status","visible_at");--> statement-breakpoint
CREATE INDEX "queue_message_delivery_message_idx" ON "queue_message_delivery" USING btree ("message_id");--> statement-breakpoint
CREATE INDEX "queue_usage_log_organization_id_idx" ON "queue_usage_log" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "queue_usage_log_queue_id_idx" ON "queue_usage_log" USING btree ("queue_id");--> statement-breakpoint
CREATE INDEX "queue_usage_log_processed_at_idx" ON "queue_usage_log" USING btree ("processed_at");--> statement-breakpoint
CREATE INDEX "queue_usage_log_created_at_idx" ON "queue_usage_log" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "workflow_organization_id_idx" ON "workflow" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "workflow_org_name_idx" ON "workflow" USING btree ("organization_id","name");--> statement-breakpoint
CREATE INDEX "workflow_execution_workflow_idx" ON "workflow_execution" USING btree ("workflow_id");--> statement-breakpoint
CREATE INDEX "workflow_execution_status_idx" ON "workflow_execution" USING btree ("status");--> statement-breakpoint
CREATE INDEX "workflow_step_execution_exec_idx" ON "workflow_step_execution" USING btree ("workflow_execution_id");--> statement-breakpoint
CREATE INDEX "workflow_usage_log_organization_id_idx" ON "workflow_usage_log" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "workflow_usage_log_workflow_id_idx" ON "workflow_usage_log" USING btree ("workflow_id");--> statement-breakpoint
CREATE INDEX "workflow_usage_log_processed_at_idx" ON "workflow_usage_log" USING btree ("processed_at");--> statement-breakpoint
CREATE INDEX "workflow_usage_log_created_at_idx" ON "workflow_usage_log" USING btree ("created_at");
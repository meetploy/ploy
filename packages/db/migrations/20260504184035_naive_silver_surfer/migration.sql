CREATE TYPE "public"."cron_execution_status" AS ENUM('pending', 'running', 'completed', 'failed');--> statement-breakpoint
CREATE TABLE "cron_execution" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"project_cron_binding_id" text,
	"project_id" text,
	"organization_id" text NOT NULL,
	"binding_name" text NOT NULL,
	"cron_expression" text NOT NULL,
	"deployment_host" text,
	"trace_id" text,
	"status" "cron_execution_status" DEFAULT 'running' NOT NULL,
	"error_message" text,
	"duration_ms" integer,
	"scheduled_time" timestamp NOT NULL,
	"triggered_at" timestamp DEFAULT now() NOT NULL,
	"completed_at" timestamp
);
--> statement-breakpoint
CREATE TABLE "project_cron_binding" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"project_id" text NOT NULL,
	"binding_name" text NOT NULL,
	"cron_expression" text NOT NULL,
	"deployment_host" text,
	"last_triggered_minute" bigint,
	CONSTRAINT "project_cron_binding_project_binding_unique" UNIQUE("project_id","binding_name")
);
--> statement-breakpoint
ALTER TABLE "cron_execution" ADD CONSTRAINT "cron_execution_project_cron_binding_id_project_cron_binding_id_fk" FOREIGN KEY ("project_cron_binding_id") REFERENCES "public"."project_cron_binding"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cron_execution" ADD CONSTRAINT "cron_execution_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cron_execution" ADD CONSTRAINT "cron_execution_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_cron_binding" ADD CONSTRAINT "project_cron_binding_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "cron_execution_project_id_idx" ON "cron_execution" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "cron_execution_binding_id_idx" ON "cron_execution" USING btree ("project_cron_binding_id");--> statement-breakpoint
CREATE INDEX "cron_execution_organization_id_idx" ON "cron_execution" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "cron_execution_status_idx" ON "cron_execution" USING btree ("status");--> statement-breakpoint
CREATE INDEX "cron_execution_triggered_at_idx" ON "cron_execution" USING btree ("triggered_at");--> statement-breakpoint
CREATE INDEX "project_cron_binding_project_id_idx" ON "project_cron_binding" USING btree ("project_id");
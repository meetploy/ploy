CREATE TYPE "public"."alarm_entry_status" AS ENUM('pending', 'fired', 'cancelled');--> statement-breakpoint
CREATE TABLE "alarm" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"name" text NOT NULL,
	"organization_id" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "alarm_entry" (
	"id" text NOT NULL,
	"alarm_id" text NOT NULL,
	"organization_id" text NOT NULL,
	"deployment_host" text,
	"scheduled_time" timestamp NOT NULL,
	"payload" jsonb,
	"interval_ms" integer,
	"status" "alarm_entry_status" DEFAULT 'pending' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "alarm_entry_alarm_id_id_pk" PRIMARY KEY("alarm_id","id")
);
--> statement-breakpoint
CREATE TABLE "project_alarm_binding" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"project_id" text NOT NULL,
	"alarm_id" text NOT NULL,
	"binding_name" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "alarm" ADD CONSTRAINT "alarm_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "alarm_entry" ADD CONSTRAINT "alarm_entry_alarm_id_alarm_id_fk" FOREIGN KEY ("alarm_id") REFERENCES "public"."alarm"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "alarm_entry" ADD CONSTRAINT "alarm_entry_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_alarm_binding" ADD CONSTRAINT "project_alarm_binding_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_alarm_binding" ADD CONSTRAINT "project_alarm_binding_alarm_id_alarm_id_fk" FOREIGN KEY ("alarm_id") REFERENCES "public"."alarm"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "alarm_organization_id_idx" ON "alarm" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "alarm_org_name_idx" ON "alarm" USING btree ("organization_id","name");--> statement-breakpoint
CREATE INDEX "alarm_entry_status_time_idx" ON "alarm_entry" USING btree ("status","scheduled_time");--> statement-breakpoint
CREATE INDEX "alarm_entry_alarm_id_idx" ON "alarm_entry" USING btree ("alarm_id");--> statement-breakpoint
CREATE INDEX "project_alarm_binding_project_id_idx" ON "project_alarm_binding" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "project_alarm_binding_alarm_id_idx" ON "project_alarm_binding" USING btree ("alarm_id");--> statement-breakpoint
CREATE INDEX "project_alarm_binding_project_binding_idx" ON "project_alarm_binding" USING btree ("project_id","binding_name");
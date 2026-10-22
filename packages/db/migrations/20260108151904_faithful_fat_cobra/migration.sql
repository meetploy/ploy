CREATE TABLE "database" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"name" text NOT NULL,
	"organization_id" text NOT NULL,
	"region" text DEFAULT 'us-central1' NOT NULL
);
--> statement-breakpoint
CREATE TABLE "db_usage_log" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"organization_id" text NOT NULL,
	"database_id" text NOT NULL,
	"rows_read" integer DEFAULT 0 NOT NULL,
	"rows_written" integer DEFAULT 0 NOT NULL,
	"price" text,
	"processed_at" timestamp,
	"metadata" jsonb
);
--> statement-breakpoint
CREATE TABLE "project_database_binding" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"project_id" text NOT NULL,
	"database_id" text NOT NULL,
	"binding_name" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "database" ADD CONSTRAINT "database_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "db_usage_log" ADD CONSTRAINT "db_usage_log_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "db_usage_log" ADD CONSTRAINT "db_usage_log_database_id_database_id_fk" FOREIGN KEY ("database_id") REFERENCES "public"."database"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_database_binding" ADD CONSTRAINT "project_database_binding_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_database_binding" ADD CONSTRAINT "project_database_binding_database_id_database_id_fk" FOREIGN KEY ("database_id") REFERENCES "public"."database"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "database_organization_id_idx" ON "database" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "database_org_name_idx" ON "database" USING btree ("organization_id","name");--> statement-breakpoint
CREATE INDEX "db_usage_log_organization_id_idx" ON "db_usage_log" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "db_usage_log_database_id_idx" ON "db_usage_log" USING btree ("database_id");--> statement-breakpoint
CREATE INDEX "db_usage_log_processed_at_idx" ON "db_usage_log" USING btree ("processed_at");--> statement-breakpoint
CREATE INDEX "db_usage_log_created_at_idx" ON "db_usage_log" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "project_database_binding_project_id_idx" ON "project_database_binding" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "project_database_binding_database_id_idx" ON "project_database_binding" USING btree ("database_id");--> statement-breakpoint
CREATE INDEX "project_database_binding_project_binding_idx" ON "project_database_binding" USING btree ("project_id","binding_name");--> statement-breakpoint
ALTER TABLE "project" DROP COLUMN "uses_d_1";
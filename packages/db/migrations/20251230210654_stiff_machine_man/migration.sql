CREATE TABLE "d1_usage_log" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"organization_id" text NOT NULL,
	"project_id" text NOT NULL,
	"rows_read" integer DEFAULT 0 NOT NULL,
	"rows_written" integer DEFAULT 0 NOT NULL,
	"price" text,
	"processed_at" timestamp,
	"metadata" jsonb
);
--> statement-breakpoint
ALTER TABLE "d1_usage_log" ADD CONSTRAINT "d1_usage_log_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "d1_usage_log" ADD CONSTRAINT "d1_usage_log_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "d1_usage_log_organization_id_idx" ON "d1_usage_log" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "d1_usage_log_project_id_idx" ON "d1_usage_log" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "d1_usage_log_processed_at_idx" ON "d1_usage_log" USING btree ("processed_at");--> statement-breakpoint
CREATE INDEX "d1_usage_log_created_at_idx" ON "d1_usage_log" USING btree ("created_at");
CREATE TABLE "internal_usage_log" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"organization_id" text NOT NULL,
	"project_id" text,
	"user_id" text NOT NULL,
	"kind" text NOT NULL,
	"model" text,
	"input_tokens" integer,
	"output_tokens" integer,
	"price" text,
	"processed_at" timestamp,
	"metadata" jsonb
);
--> statement-breakpoint
ALTER TABLE "internal_usage_log" ADD CONSTRAINT "internal_usage_log_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "internal_usage_log" ADD CONSTRAINT "internal_usage_log_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "internal_usage_log" ADD CONSTRAINT "internal_usage_log_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "internal_usage_log_organization_id_idx" ON "internal_usage_log" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "internal_usage_log_processed_at_idx" ON "internal_usage_log" USING btree ("processed_at");--> statement-breakpoint
CREATE INDEX "internal_usage_log_kind_idx" ON "internal_usage_log" USING btree ("kind");
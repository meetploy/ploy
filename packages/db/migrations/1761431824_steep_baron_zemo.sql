CREATE TYPE "public"."environment_variable_environment" AS ENUM('production', 'preview');--> statement-breakpoint
CREATE TYPE "public"."environment_variable_kind" AS ENUM('secret', 'plaintext');--> statement-breakpoint
CREATE TABLE "environment_variable" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"project_id" text NOT NULL,
	"key" text NOT NULL,
	"value" text NOT NULL,
	"kind" "environment_variable_kind" DEFAULT 'plaintext' NOT NULL,
	"environment" "environment_variable_environment" DEFAULT 'production' NOT NULL
);
--> statement-breakpoint
ALTER TABLE "environment_variable" ADD CONSTRAINT "environment_variable_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "environment_variable_project_id_idx" ON "environment_variable" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "environment_variable_environment_idx" ON "environment_variable" USING btree ("environment");
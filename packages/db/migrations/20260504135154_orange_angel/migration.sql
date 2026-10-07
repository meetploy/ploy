CREATE TABLE "repository_pending_project" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"repository_id" text NOT NULL,
	"ploy_config_path" text NOT NULL,
	"default_name" text NOT NULL,
	"dismissed" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
ALTER TABLE "project" ADD COLUMN "ploy_config_path" text;--> statement-breakpoint
ALTER TABLE "repository" ADD COLUMN "ploy_workspace_path" text;--> statement-breakpoint
ALTER TABLE "repository_pending_project" ADD CONSTRAINT "repository_pending_project_repository_id_repository_id_fk" FOREIGN KEY ("repository_id") REFERENCES "public"."repository"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "repo_pending_project_repository_id_idx" ON "repository_pending_project" USING btree ("repository_id");--> statement-breakpoint
CREATE UNIQUE INDEX "repo_pending_project_repo_config_unq" ON "repository_pending_project" USING btree ("repository_id","ploy_config_path");
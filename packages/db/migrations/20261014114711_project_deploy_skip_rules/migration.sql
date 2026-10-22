ALTER TABLE "project" ADD COLUMN "deploy_ignored_branches" text;--> statement-breakpoint
ALTER TABLE "project" ADD COLUMN "deploy_skip_markers" text[] DEFAULT '{}'::text[] NOT NULL;
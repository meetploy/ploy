ALTER TABLE "project" ADD COLUMN "base" text;--> statement-breakpoint
ALTER TABLE "project" ADD COLUMN "monorepo" boolean DEFAULT false NOT NULL;
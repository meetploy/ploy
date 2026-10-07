ALTER TABLE "deployment" ADD COLUMN "sanitized_branch" text DEFAULT 'main' NOT NULL;--> statement-breakpoint
UPDATE "deployment" SET "sanitized_branch" = REGEXP_REPLACE(REGEXP_REPLACE(REGEXP_REPLACE("branch", '[^a-zA-Z0-9._-]', '-', 'g'), '-+', '-', 'g'), '^-+|-+$', '', 'g');--> statement-breakpoint
CREATE INDEX "deployment_sanitized_branch_idx" ON "deployment" USING btree ("sanitized_branch");
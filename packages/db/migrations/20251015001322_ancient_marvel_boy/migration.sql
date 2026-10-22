ALTER TABLE "deployment" ADD COLUMN "commit_message" text;--> statement-breakpoint
ALTER TABLE "deployment" ADD COLUMN "branch" text DEFAULT 'main' NOT NULL;--> statement-breakpoint
CREATE INDEX "deployment_branch_idx" ON "deployment" USING btree ("branch");
ALTER TABLE "deployment" ADD COLUMN "pr_number" integer;--> statement-breakpoint
CREATE INDEX "deployment_pr_number_idx" ON "deployment" USING btree ("pr_number");
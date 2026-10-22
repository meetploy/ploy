ALTER TABLE "project" ADD COLUMN "latest_deployment_id" text;--> statement-breakpoint
CREATE INDEX "project_latest_deployment_id_idx" ON "project" USING btree ("latest_deployment_id");
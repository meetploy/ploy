ALTER TABLE "project" ADD COLUMN "deployment_url" text;--> statement-breakpoint
CREATE INDEX "project_deployment_url_idx" ON "project" USING btree ("deployment_url");--> statement-breakpoint
ALTER TABLE "project" ADD CONSTRAINT "project_deploymentUrl_unique" UNIQUE("deployment_url");
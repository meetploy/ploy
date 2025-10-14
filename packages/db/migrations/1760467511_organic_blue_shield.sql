ALTER TABLE "deployment" DROP CONSTRAINT "deployment_url_unique";--> statement-breakpoint
ALTER TABLE "project" ALTER COLUMN "deployment_url" SET NOT NULL;
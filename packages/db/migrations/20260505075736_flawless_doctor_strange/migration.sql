ALTER TABLE "database" ADD COLUMN "turso_cloud_id" text;--> statement-breakpoint
UPDATE "database" SET "turso_cloud_id" = substring(replace(gen_random_uuid()::text, '-', '') from 1 for 20) WHERE "turso_cloud_id" IS NULL;--> statement-breakpoint
ALTER TABLE "database" ALTER COLUMN "turso_cloud_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "database" ADD CONSTRAINT "database_tursoCloudId_unique" UNIQUE("turso_cloud_id");
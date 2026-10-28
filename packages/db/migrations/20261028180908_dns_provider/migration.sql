CREATE TYPE "dns_provider" AS ENUM('self_hosted', 'google_cloud_dns');--> statement-breakpoint
CREATE TYPE "dns_sync_status" AS ENUM('pending', 'synced', 'failed');--> statement-breakpoint
ALTER TABLE "organization_domain" ADD COLUMN "dns_provider" "dns_provider" DEFAULT 'self_hosted'::"dns_provider" NOT NULL;--> statement-breakpoint
ALTER TABLE "organization_domain" ADD COLUMN "dns_zone_ref" text;--> statement-breakpoint
ALTER TABLE "organization_domain" ADD COLUMN "dns_sync_status" "dns_sync_status" DEFAULT 'pending'::"dns_sync_status" NOT NULL;--> statement-breakpoint
ALTER TABLE "organization_domain" ADD COLUMN "dns_synced_at" timestamp;--> statement-breakpoint
ALTER TABLE "organization_domain" ADD COLUMN "dns_sync_error" text;--> statement-breakpoint
ALTER TABLE "organization_domain" ADD COLUMN "dns_revision" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "organization_domain" ADD COLUMN "dns_synced_revision" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "organization_domain" ADD COLUMN "dns_sync_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "organization_domain" ADD COLUMN "dns_sync_retry_at" timestamp;--> statement-breakpoint
ALTER TABLE "organization_domain" ADD COLUMN "ns_checked_at" timestamp;--> statement-breakpoint
UPDATE "organization_domain" SET "dns_zone_ref" = "id", "dns_sync_status" = 'synced' WHERE "dns_management_mode" = 'ploy_managed';--> statement-breakpoint
CREATE INDEX "organization_domain_dns_sync_idx" ON "organization_domain" ("dns_management_mode","dns_sync_status");
DROP TABLE "database_backup_snapshot" CASCADE;--> statement-breakpoint
DROP TABLE "database_restore" CASCADE;--> statement-breakpoint
DROP TABLE "dns_record" CASCADE;--> statement-breakpoint
DROP TABLE "organization_backup" CASCADE;--> statement-breakpoint
DROP TABLE "organization_domain" CASCADE;--> statement-breakpoint
ALTER TABLE "organization" DROP COLUMN "assigned_nameservers";--> statement-breakpoint
DROP TYPE "public"."backup_status";--> statement-breakpoint
DROP TYPE "public"."dns_management_mode";--> statement-breakpoint
DROP TYPE "public"."dns_record_type";--> statement-breakpoint
DROP TYPE "public"."domain_verification_status";--> statement-breakpoint
DROP TYPE "public"."restore_status";
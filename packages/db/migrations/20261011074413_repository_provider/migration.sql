CREATE TYPE "repository_provider" AS ENUM('github', 'ploy');--> statement-breakpoint
CREATE TYPE "source_migration_kind" AS ENUM('github_to_ploy', 'ploy_to_github', 'enable_github_sync');--> statement-breakpoint
CREATE TYPE "source_migration_status" AS ENUM('pending', 'running', 'success', 'failure');--> statement-breakpoint
CREATE TYPE "storage_sync_status" AS ENUM('pending', 'syncing', 'synced', 'failed');--> statement-breakpoint
CREATE TABLE "source_migration" (
	"id" text COLLATE "C" PRIMARY KEY,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"project_id" text COLLATE "C" NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL,
	"requested_by_user_id" text COLLATE "C",
	"kind" "source_migration_kind" NOT NULL,
	"status" "source_migration_status" DEFAULT 'pending'::"source_migration_status" NOT NULL,
	"from_repository_id" text COLLATE "C",
	"to_repository_id" text COLLATE "C",
	"error_message" text,
	"started_at" timestamp,
	"completed_at" timestamp
);
--> statement-breakpoint
CREATE TABLE "storage_webhook" (
	"id" text COLLATE "C" PRIMARY KEY,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"repository_id" text COLLATE "C",
	"event_type" text NOT NULL,
	"dedupe_key" text NOT NULL CONSTRAINT "storage_webhook_dedupe_key_unique" UNIQUE,
	"payload" jsonb NOT NULL,
	"processed" boolean DEFAULT false NOT NULL,
	"processed_at" timestamp,
	"error_message" text
);
--> statement-breakpoint
ALTER TABLE "repository" ADD COLUMN "provider" "repository_provider" DEFAULT 'github'::"repository_provider" NOT NULL;--> statement-breakpoint
ALTER TABLE "repository" ADD COLUMN "organization_id" text COLLATE "C";--> statement-breakpoint
ALTER TABLE "repository" ADD COLUMN "storage_repo_id" text;--> statement-breakpoint
ALTER TABLE "repository" ADD COLUMN "storage_upstream" jsonb;--> statement-breakpoint
ALTER TABLE "repository" ADD COLUMN "storage_sync_status" "storage_sync_status";--> statement-breakpoint
ALTER TABLE "repository" ADD COLUMN "storage_sync_error" text;--> statement-breakpoint
ALTER TABLE "repository" ADD COLUMN "storage_synced_at" timestamp;--> statement-breakpoint
ALTER TABLE "repository" ALTER COLUMN "github_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "repository" ALTER COLUMN "ssh_url" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "repository" ADD CONSTRAINT "repository_storage_repo_id_unique" UNIQUE("storage_repo_id");--> statement-breakpoint
CREATE INDEX "repository_organization_id_idx" ON "repository" ("organization_id");--> statement-breakpoint
CREATE INDEX "source_migration_project_id_idx" ON "source_migration" ("project_id");--> statement-breakpoint
CREATE INDEX "source_migration_status_created_at_idx" ON "source_migration" ("status","created_at");--> statement-breakpoint
CREATE INDEX "storage_webhook_repository_id_idx" ON "storage_webhook" ("repository_id");--> statement-breakpoint
CREATE INDEX "storage_webhook_created_at_idx" ON "storage_webhook" ("created_at");--> statement-breakpoint
ALTER TABLE "repository" ADD CONSTRAINT "repository_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "source_migration" ADD CONSTRAINT "source_migration_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "source_migration" ADD CONSTRAINT "source_migration_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "source_migration" ADD CONSTRAINT "source_migration_requested_by_user_id_user_id_fkey" FOREIGN KEY ("requested_by_user_id") REFERENCES "user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "source_migration" ADD CONSTRAINT "source_migration_from_repository_id_repository_id_fkey" FOREIGN KEY ("from_repository_id") REFERENCES "repository"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "source_migration" ADD CONSTRAINT "source_migration_to_repository_id_repository_id_fkey" FOREIGN KEY ("to_repository_id") REFERENCES "repository"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "storage_webhook" ADD CONSTRAINT "storage_webhook_repository_id_repository_id_fkey" FOREIGN KEY ("repository_id") REFERENCES "repository"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "repository" ADD CONSTRAINT "repository_provider_identity" CHECK (("provider" = 'github' AND "github_id" IS NOT NULL) OR ("provider" = 'ploy' AND "storage_repo_id" IS NOT NULL AND "organization_id" IS NOT NULL));
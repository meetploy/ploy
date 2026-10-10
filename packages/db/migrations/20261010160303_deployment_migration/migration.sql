CREATE TYPE "deployment_migration_status" AS ENUM('pending', 'running', 'success', 'failure');--> statement-breakpoint
CREATE TABLE "database_migration_audit" (
	"id" text COLLATE "C" PRIMARY KEY,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"project_id" text COLLATE "C" NOT NULL,
	"deployment_id" text COLLATE "C" NOT NULL,
	"database_id" text COLLATE "C" NOT NULL,
	"binding_name" text NOT NULL,
	"commit_sha" text,
	"filename" text NOT NULL,
	"checksum" text NOT NULL,
	"source" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "deployment_migration" (
	"id" text COLLATE "C" PRIMARY KEY,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"deployment_id" text COLLATE "C" NOT NULL CONSTRAINT "deployment_migration_deployment_unique" UNIQUE,
	"status" "deployment_migration_status" DEFAULT 'pending'::"deployment_migration_status" NOT NULL,
	"apply_migrations" boolean NOT NULL,
	"artifact_checksums" jsonb,
	"error" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"lease_owner" text,
	"lease_expires_at" timestamp,
	"started_at" timestamp,
	"completed_at" timestamp
);
--> statement-breakpoint
CREATE INDEX "database_migration_audit_project_id_idx" ON "database_migration_audit" ("project_id");--> statement-breakpoint
CREATE INDEX "database_migration_audit_database_id_idx" ON "database_migration_audit" ("database_id");--> statement-breakpoint
CREATE INDEX "deployment_migration_status_idx" ON "deployment_migration" ("status");--> statement-breakpoint
ALTER TABLE "database_migration_audit" ADD CONSTRAINT "database_migration_audit_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "deployment_migration" ADD CONSTRAINT "deployment_migration_deployment_id_deployment_id_fkey" FOREIGN KEY ("deployment_id") REFERENCES "deployment"("id") ON DELETE CASCADE;
CREATE TABLE "private_profile_connection" (
	"project_id" text COLLATE "C",
	"organization_id" text COLLATE "C" NOT NULL,
	"owner_id" text,
	"connection_id" text,
	"version" integer NOT NULL,
	"revoked_through_version" integer DEFAULT 0 NOT NULL,
	"next_profile_generation" integer DEFAULT 1 NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "private_profile_connection_pkey" PRIMARY KEY("project_id","owner_id","connection_id")
);
--> statement-breakpoint
CREATE TABLE "private_profile_protection_evidence" (
	"id" text PRIMARY KEY,
	"project_id" text COLLATE "C" NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL,
	"source_hash" text NOT NULL,
	"provider" text NOT NULL,
	"template_snapshot_id" text NOT NULL,
	"observations" jsonb NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "private_protected_profile" (
	"id" text PRIMARY KEY,
	"project_id" text COLLATE "C" NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL,
	"owner_id" text NOT NULL,
	"connection_id" text NOT NULL,
	"version" integer NOT NULL,
	"generation" integer NOT NULL,
	"binding" jsonb NOT NULL,
	"ciphertext" text NOT NULL,
	"files" jsonb NOT NULL,
	"expires_at" timestamp NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"revoked_at" timestamp
);
--> statement-breakpoint
CREATE TABLE "sandbox_execution_lease" (
	"id" text PRIMARY KEY,
	"project_id" text COLLATE "C" NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL,
	"owner_id" text NOT NULL,
	"connection_id" text NOT NULL,
	"version" integer NOT NULL,
	"sandbox_external_id" text NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"binding" jsonb NOT NULL,
	"expires_at" timestamp NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "sandbox" ADD COLUMN "protected_lease" jsonb;--> statement-breakpoint
CREATE INDEX "private_profile_evidence_project_idx" ON "private_profile_protection_evidence" ("project_id","source_hash");--> statement-breakpoint
CREATE INDEX "private_profile_connection_idx" ON "private_protected_profile" ("project_id","owner_id","connection_id","version");--> statement-breakpoint
CREATE UNIQUE INDEX "sandbox_lease_active_connection_idx" ON "sandbox_execution_lease" ("project_id","owner_id","connection_id") WHERE "active" = true;--> statement-breakpoint
CREATE INDEX "sandbox_lease_project_idx" ON "sandbox_execution_lease" ("project_id");--> statement-breakpoint
ALTER TABLE "private_profile_connection" ADD CONSTRAINT "private_profile_connection_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "private_profile_connection" ADD CONSTRAINT "private_profile_connection_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "private_profile_protection_evidence" ADD CONSTRAINT "private_profile_protection_evidence_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "private_profile_protection_evidence" ADD CONSTRAINT "private_profile_protection_evidence_kVcrSnp8wBvL_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "private_protected_profile" ADD CONSTRAINT "private_protected_profile_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "private_protected_profile" ADD CONSTRAINT "private_protected_profile_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "sandbox_execution_lease" ADD CONSTRAINT "sandbox_execution_lease_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "sandbox_execution_lease" ADD CONSTRAINT "sandbox_execution_lease_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE;
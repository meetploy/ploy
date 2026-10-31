CREATE TABLE "repository_broker_grant" (
	"id" text COLLATE "C" PRIMARY KEY,
	"broker_id" text COLLATE "C" NOT NULL,
	"broker_version" integer NOT NULL,
	"owner_user_id" text COLLATE "C" NOT NULL,
	"client_id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"repository_id" text COLLATE "C",
	"repository_snapshot" jsonb,
	"provider_repository_id" text,
	"permissions" text[] NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"consent_hash" text,
	"consent_expires_at" timestamp NOT NULL,
	"expires_at" timestamp NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "repository_broker_lease" (
	"id" text COLLATE "C" PRIMARY KEY,
	"broker_id" text COLLATE "C" NOT NULL,
	"grant_id" text COLLATE "C" NOT NULL,
	"tenant_id" text NOT NULL,
	"owner_user_id" text NOT NULL,
	"task_id" text NOT NULL,
	"task_binding_key" text UNIQUE,
	"operation_key" text UNIQUE,
	"command_id" text,
	"publication_status" text,
	"publication_result" jsonb,
	"status" text DEFAULT 'pending' NOT NULL,
	"scope_hash" text NOT NULL,
	"operation" text NOT NULL,
	"command_hash" text,
	"token" text,
	"expires_at" timestamp NOT NULL,
	"credential_expires_at" timestamp,
	"credential_expiry_observed" boolean DEFAULT false NOT NULL,
	"next_cleanup_at" timestamp DEFAULT now() NOT NULL,
	"revoked_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "service_repository_broker" (
	"id" text COLLATE "C" PRIMARY KEY,
	"organization_id" text COLLATE "C" NOT NULL,
	"project_id" text COLLATE "C" NOT NULL UNIQUE,
	"native_client_id" text NOT NULL,
	"native_client_revision" integer NOT NULL,
	"issuer" text NOT NULL,
	"service_token_hash" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"publish_enabled" boolean DEFAULT false NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "repository_broker_grant_owner_idx" ON "repository_broker_grant" ("broker_id","owner_user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "repository_broker_grant_active_repo_idx" ON "repository_broker_grant" ("broker_id","owner_user_id","tenant_id","provider_repository_id") WHERE "status" = 'active';--> statement-breakpoint
CREATE INDEX "repository_broker_lease_cleanup_idx" ON "repository_broker_lease" ("next_cleanup_at","expires_at") WHERE "revoked_at" IS NULL AND "operation" <> 'bind';--> statement-breakpoint
CREATE INDEX "repository_broker_lease_task_idx" ON "repository_broker_lease" ("broker_id","task_id","command_id");--> statement-breakpoint
CREATE INDEX "repository_broker_lease_grant_idx" ON "repository_broker_lease" ("grant_id");--> statement-breakpoint
ALTER TABLE "repository_broker_grant" ADD CONSTRAINT "repository_broker_grant_ajXQzg7OkFOY_fkey" FOREIGN KEY ("broker_id") REFERENCES "service_repository_broker"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "repository_broker_grant" ADD CONSTRAINT "repository_broker_grant_owner_user_id_user_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "repository_broker_grant" ADD CONSTRAINT "repository_broker_grant_repository_id_repository_id_fkey" FOREIGN KEY ("repository_id") REFERENCES "repository"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "service_repository_broker" ADD CONSTRAINT "service_repository_broker_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "service_repository_broker" ADD CONSTRAINT "service_repository_broker_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE CASCADE;
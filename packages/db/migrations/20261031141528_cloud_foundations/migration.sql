CREATE TABLE "ai_delegation" (
	"id" text COLLATE "C" PRIMARY KEY,
	"project_id" text COLLATE "C" NOT NULL,
	"deployment_id" text COLLATE "C",
	"tenant_id" text NOT NULL,
	"task_id" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"request_count" integer DEFAULT 0 NOT NULL,
	"rate_window_start" timestamp with time zone,
	"rate_window_count" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "native_oauth_client" (
	"client_id" text PRIMARY KEY,
	"organization_id" text COLLATE "C" NOT NULL,
	"name" text NOT NULL,
	"redirect_uris" text[] NOT NULL,
	"scopes" text[] NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"allow_public_login" boolean DEFAULT false NOT NULL,
	"deleted_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "native_oauth_code" (
	"id" text COLLATE "C" PRIMARY KEY,
	"code_hash" text NOT NULL UNIQUE,
	"registration_revision" integer,
	"user_id" text COLLATE "C" NOT NULL,
	"client_id" text NOT NULL,
	"redirect_uri" text NOT NULL,
	"code_challenge" text NOT NULL,
	"scope" text NOT NULL,
	"expires_at" timestamp NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "native_oauth_consent" (
	"token_hash" text PRIMARY KEY,
	"user_id" text COLLATE "C" NOT NULL,
	"client_id" text NOT NULL,
	"registration_revision" integer NOT NULL,
	"redirect_uri" text NOT NULL,
	"code_challenge" text NOT NULL,
	"scope" text NOT NULL,
	"state" text NOT NULL,
	"expires_at" timestamp NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "native_oauth_credential" (
	"id" text COLLATE "C" PRIMARY KEY,
	"grant_id" text COLLATE "C" NOT NULL,
	"access_hash" text NOT NULL UNIQUE,
	"refresh_hash" text NOT NULL UNIQUE,
	"access_expires_at" timestamp NOT NULL,
	"used_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "native_oauth_grant" (
	"id" text COLLATE "C" PRIMARY KEY,
	"user_id" text COLLATE "C" NOT NULL,
	"client_id" text NOT NULL,
	"scope" text NOT NULL,
	"registration_revision" integer,
	"expires_at" timestamp NOT NULL,
	"revoked_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sandbox_project_policy" (
	"project_id" text COLLATE "C" PRIMARY KEY,
	"organization_id" text COLLATE "C" NOT NULL,
	"provider" text DEFAULT 'docker' NOT NULL,
	"source_kind" text DEFAULT 'docker-image' NOT NULL,
	"image" text,
	"template_name" text,
	"template_snapshot_id" text,
	"provenance" jsonb,
	"capability_profile" text DEFAULT 'isolated' NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"disabled_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sandbox_recipe_operation" (
	"id" text COLLATE "C" PRIMARY KEY,
	"organization_id" text COLLATE "C" NOT NULL,
	"project_id" text COLLATE "C" NOT NULL,
	"idempotency_key" text NOT NULL,
	"recipe_hash" text NOT NULL,
	"source_digest" text NOT NULL,
	"recipe" jsonb NOT NULL,
	"state" jsonb NOT NULL,
	"phase" text DEFAULT 'pending' NOT NULL,
	"error_code" text,
	"lease_owner" text,
	"lease_until" timestamp,
	"expires_at" timestamp NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "sandbox_recipe_operation_idempotency_unique" UNIQUE("organization_id","project_id","idempotency_key")
);
--> statement-breakpoint
ALTER TABLE "sandbox" ADD COLUMN "launch_policy_key" text;--> statement-breakpoint
CREATE INDEX "native_oauth_client_organization_id_idx" ON "native_oauth_client" ("organization_id");--> statement-breakpoint
CREATE INDEX "native_oauth_code_user_id_idx" ON "native_oauth_code" ("user_id");--> statement-breakpoint
CREATE INDEX "native_oauth_consent_client_id_idx" ON "native_oauth_consent" ("client_id");--> statement-breakpoint
CREATE INDEX "native_oauth_credential_grant_id_idx" ON "native_oauth_credential" ("grant_id");--> statement-breakpoint
CREATE INDEX "native_oauth_grant_user_id_idx" ON "native_oauth_grant" ("user_id");--> statement-breakpoint
CREATE INDEX "sandbox_project_policy_organization_idx" ON "sandbox_project_policy" ("organization_id");--> statement-breakpoint
CREATE INDEX "sandbox_recipe_operation_project_idx" ON "sandbox_recipe_operation" ("project_id");--> statement-breakpoint
ALTER TABLE "ai_delegation" ADD CONSTRAINT "ai_delegation_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "ai_delegation" ADD CONSTRAINT "ai_delegation_deployment_id_deployment_id_fkey" FOREIGN KEY ("deployment_id") REFERENCES "deployment"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "native_oauth_client" ADD CONSTRAINT "native_oauth_client_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "native_oauth_code" ADD CONSTRAINT "native_oauth_code_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "native_oauth_consent" ADD CONSTRAINT "native_oauth_consent_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "native_oauth_consent" ADD CONSTRAINT "native_oauth_consent_DhEcXKRZdY6G_fkey" FOREIGN KEY ("client_id") REFERENCES "native_oauth_client"("client_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "native_oauth_credential" ADD CONSTRAINT "native_oauth_credential_grant_id_native_oauth_grant_id_fkey" FOREIGN KEY ("grant_id") REFERENCES "native_oauth_grant"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "native_oauth_grant" ADD CONSTRAINT "native_oauth_grant_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "sandbox_project_policy" ADD CONSTRAINT "sandbox_project_policy_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "sandbox_project_policy" ADD CONSTRAINT "sandbox_project_policy_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "sandbox_recipe_operation" ADD CONSTRAINT "sandbox_recipe_operation_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "sandbox_recipe_operation" ADD CONSTRAINT "sandbox_recipe_operation_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE RESTRICT;
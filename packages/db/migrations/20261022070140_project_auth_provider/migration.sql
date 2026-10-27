CREATE TYPE "auth_provider" AS ENUM('google', 'apple', 'github');--> statement-breakpoint
CREATE TABLE "project_auth_provider" (
	"id" text COLLATE "C" PRIMARY KEY,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"auth_binding_id" text COLLATE "C" NOT NULL,
	"provider" "auth_provider" NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"client_id" text NOT NULL,
	"client_secret" text NOT NULL,
	"team_id" text,
	"key_id" text,
	CONSTRAINT "project_auth_provider_binding_provider_unique" UNIQUE("auth_binding_id","provider")
);
--> statement-breakpoint
ALTER TABLE "project_auth_binding" ADD COLUMN "password_enabled" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "project_auth_binding" ADD COLUMN "passkey_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "project_auth_binding" ADD COLUMN "session_expiry" integer DEFAULT 604800 NOT NULL;--> statement-breakpoint
ALTER TABLE "project_auth_provider" ADD CONSTRAINT "project_auth_provider_6j2FjBKmVz1m_fkey" FOREIGN KEY ("auth_binding_id") REFERENCES "project_auth_binding"("id") ON DELETE CASCADE;
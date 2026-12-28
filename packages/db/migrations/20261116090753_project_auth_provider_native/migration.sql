ALTER TABLE "project_auth_provider" ADD COLUMN "audiences" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "project_auth_provider" ADD COLUMN "authorized_parties" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "project_auth_provider" ADD COLUMN "require_nonce" boolean DEFAULT false NOT NULL;
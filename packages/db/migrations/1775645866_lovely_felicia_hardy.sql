ALTER TABLE "database" ADD COLUMN "provider" text DEFAULT 'local' NOT NULL;--> statement-breakpoint
ALTER TABLE "database" ADD COLUMN "turso_url" text;--> statement-breakpoint
ALTER TABLE "database" ADD COLUMN "turso_auth_token" text;--> statement-breakpoint
CREATE INDEX "database_provider_idx" ON "database" USING btree ("provider");
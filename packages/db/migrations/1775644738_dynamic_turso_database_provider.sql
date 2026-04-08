ALTER TABLE "database"
ADD COLUMN "provider" text NOT NULL DEFAULT 'local';

ALTER TABLE "database"
ADD COLUMN "turso_url" text;

ALTER TABLE "database"
ADD COLUMN "turso_auth_token" text;

CREATE INDEX "database_provider_idx" ON "database" ("provider");

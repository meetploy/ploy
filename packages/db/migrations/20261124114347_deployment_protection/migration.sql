CREATE TYPE "deployment_access_token_kind" AS ENUM('code', 'session');--> statement-breakpoint
CREATE TYPE "deployment_protection" AS ENUM('none', 'previews', 'all');--> statement-breakpoint
CREATE TABLE "deployment_access_token" (
	"token_hash" text PRIMARY KEY,
	"kind" "deployment_access_token_kind" NOT NULL,
	"project_id" text COLLATE "C" NOT NULL,
	"user_id" text COLLATE "C" NOT NULL,
	"host" text NOT NULL,
	"expires_at" timestamp NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "project" ADD COLUMN "deployment_protection" "deployment_protection" DEFAULT 'none'::"deployment_protection" NOT NULL;--> statement-breakpoint
CREATE INDEX "deployment_access_token_project_id_idx" ON "deployment_access_token" ("project_id");--> statement-breakpoint
CREATE INDEX "deployment_access_token_user_id_idx" ON "deployment_access_token" ("user_id");--> statement-breakpoint
CREATE INDEX "deployment_access_token_expires_at_idx" ON "deployment_access_token" ("expires_at");--> statement-breakpoint
ALTER TABLE "deployment_access_token" ADD CONSTRAINT "deployment_access_token_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "deployment_access_token" ADD CONSTRAINT "deployment_access_token_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;
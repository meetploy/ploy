CREATE TABLE "repository_broker_customer_consent" (
	"id" text COLLATE "C" PRIMARY KEY,
	"broker_id" text COLLATE "C" NOT NULL,
	"broker_version" integer NOT NULL,
	"app_id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"customer_issuer" text NOT NULL,
	"customer_subject" text NOT NULL,
	"account_email" text,
	"account_attempts" integer DEFAULT 0 NOT NULL,
	"permissions" text[] NOT NULL,
	"ticket_hash" text,
	"browser_hash" text,
	"state_hash" text,
	"code_verifier" text,
	"github_token" text,
	"github_user_id" bigint,
	"github_login" text,
	"grant_expires_at" timestamp NOT NULL,
	"expires_at" timestamp NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "repository_broker_grant" ADD COLUMN "customer_issuer" text;--> statement-breakpoint
ALTER TABLE "repository_broker_grant" ADD COLUMN "customer_subject" text;--> statement-breakpoint
ALTER TABLE "repository_broker_grant" ADD COLUMN "customer_github" jsonb;--> statement-breakpoint
ALTER TABLE "repository_broker_grant" ALTER COLUMN "owner_user_id" DROP NOT NULL;--> statement-breakpoint
CREATE INDEX "repository_broker_customer_consent_expires_idx" ON "repository_broker_customer_consent" ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "repository_broker_grant_active_customer_repo_idx" ON "repository_broker_grant" ("broker_id","customer_issuer","customer_subject","tenant_id","provider_repository_id") WHERE "status" = 'active' AND "customer_subject" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "repository_broker_customer_consent" ADD CONSTRAINT "repository_broker_customer_consent_fKlWfV0MhCOb_fkey" FOREIGN KEY ("broker_id") REFERENCES "service_repository_broker"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "repository_broker_grant" ADD CONSTRAINT "repository_broker_grant_principal" CHECK (("owner_user_id" IS NOT NULL AND "customer_issuer" IS NULL AND "customer_subject" IS NULL AND "customer_github" IS NULL) OR ("owner_user_id" IS NULL AND "customer_issuer" IS NOT NULL AND "customer_subject" IS NOT NULL AND "customer_github" IS NOT NULL));
CREATE TABLE "email_suppression_lift" (
	"id" text COLLATE "C" PRIMARY KEY,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"email" text NOT NULL,
	"organization_id" text COLLATE "C",
	"project_id" text COLLATE "C",
	"user_id" text COLLATE "C",
	"admin" boolean NOT NULL,
	"via_token" boolean NOT NULL,
	"reason" "email_suppression_reason" NOT NULL,
	"detail" text,
	"blocked_at" timestamp NOT NULL,
	"bounces" integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX "email_suppression_lift_email_created_idx" ON "email_suppression_lift" ("email","created_at");--> statement-breakpoint
CREATE INDEX "email_suppression_lift_org_created_idx" ON "email_suppression_lift" ("organization_id","created_at");--> statement-breakpoint
ALTER TABLE "email_suppression_lift" ADD CONSTRAINT "email_suppression_lift_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "email_suppression_lift" ADD CONSTRAINT "email_suppression_lift_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "email_suppression_lift" ADD CONSTRAINT "email_suppression_lift_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE SET NULL;--> statement-breakpoint
-- Moved to the end: every send reads email_suppression, so its lock must not be
-- held while the foreign keys above wait for theirs. The constant default
-- rewrites no rows.
ALTER TABLE "email_suppression" ADD COLUMN "provider_refused" boolean DEFAULT false NOT NULL;

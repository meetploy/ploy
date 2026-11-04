CREATE TABLE "analytics_request_link" (
	"project_id" text COLLATE "C",
	"request_id" text,
	"correlation_hash" text NOT NULL,
	"expires_at" timestamp NOT NULL,
	CONSTRAINT "analytics_request_link_pkey" PRIMARY KEY("project_id","request_id")
);
--> statement-breakpoint
CREATE TABLE "analytics_web_link" (
	"project_id" text COLLATE "C",
	"event_id" text,
	"correlation_hash" text NOT NULL,
	"expires_at" timestamp NOT NULL,
	CONSTRAINT "analytics_web_link_pkey" PRIMARY KEY("project_id","event_id")
);
--> statement-breakpoint
CREATE TABLE "product_analytics_alias" (
	"project_id" text COLLATE "C",
	"anonymous_hash" text,
	"person_id" text NOT NULL,
	"expires_at" timestamp NOT NULL,
	CONSTRAINT "product_analytics_alias_pkey" PRIMARY KEY("project_id","anonymous_hash")
);
--> statement-breakpoint
CREATE TABLE "product_analytics_person" (
	"id" text PRIMARY KEY,
	"project_id" text COLLATE "C" NOT NULL,
	"distinct_id" text NOT NULL,
	"email" text,
	"organization_id" text,
	"email_hash" text,
	"organization_hash" text,
	"assertion" text NOT NULL,
	"first_seen_at" timestamp DEFAULT now() NOT NULL,
	"last_seen_at" timestamp NOT NULL,
	"expires_at" timestamp NOT NULL
);
--> statement-breakpoint
ALTER TABLE "product_analytics_config" ADD COLUMN "identified_users_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "product_analytics_config" ADD COLUMN "correlation_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX "analytics_request_context_idx" ON "analytics_request_link" ("project_id","correlation_hash");--> statement-breakpoint
CREATE INDEX "analytics_request_expiry_idx" ON "analytics_request_link" ("expires_at");--> statement-breakpoint
CREATE INDEX "analytics_web_context_idx" ON "analytics_web_link" ("project_id","correlation_hash");--> statement-breakpoint
CREATE INDEX "analytics_web_expiry_idx" ON "analytics_web_link" ("expires_at");--> statement-breakpoint
CREATE INDEX "analytics_alias_person_idx" ON "product_analytics_alias" ("project_id","person_id");--> statement-breakpoint
CREATE INDEX "analytics_person_project_email_idx" ON "product_analytics_person" ("project_id","email_hash");--> statement-breakpoint
CREATE INDEX "analytics_person_project_org_idx" ON "product_analytics_person" ("project_id","organization_hash");--> statement-breakpoint
CREATE INDEX "analytics_person_expiry_idx" ON "product_analytics_person" ("expires_at");--> statement-breakpoint
ALTER TABLE "analytics_request_link" ADD CONSTRAINT "analytics_request_link_KDbAtnG4SdNF_fkey" FOREIGN KEY ("project_id") REFERENCES "product_analytics_config"("project_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "analytics_web_link" ADD CONSTRAINT "analytics_web_link_1gaIaowPEuA8_fkey" FOREIGN KEY ("project_id") REFERENCES "product_analytics_config"("project_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "product_analytics_alias" ADD CONSTRAINT "product_analytics_alias_hXIGBm2VtxY7_fkey" FOREIGN KEY ("project_id") REFERENCES "product_analytics_config"("project_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "product_analytics_alias" ADD CONSTRAINT "product_analytics_alias_gP5UN5Rp3f3A_fkey" FOREIGN KEY ("person_id") REFERENCES "product_analytics_person"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "product_analytics_person" ADD CONSTRAINT "product_analytics_person_Qi0VFx3e8Tqc_fkey" FOREIGN KEY ("project_id") REFERENCES "product_analytics_config"("project_id") ON DELETE CASCADE;
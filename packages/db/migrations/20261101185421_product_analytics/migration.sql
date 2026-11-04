CREATE TABLE "product_analytics_budget" (
	"project_id" text COLLATE "C",
	"month" text,
	"events" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "product_analytics_budget_pkey" PRIMARY KEY("project_id","month")
);
--> statement-breakpoint
CREATE TABLE "product_analytics_config" (
	"project_id" text COLLATE "C" PRIMARY KEY,
	"enabled" boolean DEFAULT false NOT NULL,
	"allowed_origins" jsonb DEFAULT '[]' NOT NULL,
	"event_schemas" jsonb DEFAULT '[]' NOT NULL,
	"monthly_event_limit" integer DEFAULT 10000 NOT NULL,
	"retention_days" integer DEFAULT 30 NOT NULL,
	"pseudonym_secret" text NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "product_analytics_config_limits" CHECK ("monthly_event_limit" BETWEEN 1 AND 50000 AND "retention_days" BETWEEN 1 AND 30)
);
--> statement-breakpoint
CREATE TABLE "product_analytics_event" (
	"project_id" text COLLATE "C",
	"event_id" text,
	"name" text NOT NULL,
	"version" integer NOT NULL,
	"occurred_at" timestamp NOT NULL,
	"received_at" timestamp DEFAULT now() NOT NULL,
	"expires_at" timestamp NOT NULL,
	"anonymous_id" text NOT NULL,
	"source" text NOT NULL,
	"properties" jsonb NOT NULL,
	"dimensions" jsonb NOT NULL,
	CONSTRAINT "product_analytics_event_pkey" PRIMARY KEY("project_id","event_id")
);
--> statement-breakpoint
CREATE TABLE "product_analytics_key" (
	"id" text COLLATE "C" PRIMARY KEY,
	"project_id" text COLLATE "C" NOT NULL,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"key_hash" text NOT NULL UNIQUE,
	"prefix" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"revoked_at" timestamp,
	CONSTRAINT "product_analytics_key_kind" CHECK ("kind" IN ('browser', 'server'))
);
--> statement-breakpoint
CREATE INDEX "product_analytics_event_project_time_idx" ON "product_analytics_event" ("project_id","occurred_at");--> statement-breakpoint
CREATE INDEX "product_analytics_event_expiry_idx" ON "product_analytics_event" ("expires_at");--> statement-breakpoint
CREATE INDEX "product_analytics_key_project_idx" ON "product_analytics_key" ("project_id");--> statement-breakpoint
ALTER TABLE "product_analytics_budget" ADD CONSTRAINT "product_analytics_budget_nPQersVOvBC0_fkey" FOREIGN KEY ("project_id") REFERENCES "product_analytics_config"("project_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "product_analytics_config" ADD CONSTRAINT "product_analytics_config_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "product_analytics_event" ADD CONSTRAINT "product_analytics_event_haXGjGA3uItN_fkey" FOREIGN KEY ("project_id") REFERENCES "product_analytics_config"("project_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "product_analytics_key" ADD CONSTRAINT "product_analytics_key_1FJvsseJS6Ke_fkey" FOREIGN KEY ("project_id") REFERENCES "product_analytics_config"("project_id") ON DELETE CASCADE;
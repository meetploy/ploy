CREATE TABLE "product_analytics_revenue_fact" (
	"source_id" text COLLATE "C",
	"project_id" text COLLATE "C" NOT NULL,
	"event_id" text,
	"kind" text NOT NULL,
	"occurred_at" timestamp NOT NULL,
	"received_at" timestamp NOT NULL,
	"expires_at" timestamp NOT NULL,
	"currency" text NOT NULL,
	"amount_minor" bigint NOT NULL,
	"reference_hash" text NOT NULL,
	"subscription_status" text,
	CONSTRAINT "product_analytics_revenue_fact_pkey" PRIMARY KEY("source_id","event_id"),
	CONSTRAINT "product_analytics_revenue_fact_amount" CHECK ("amount_minor" BETWEEN 0 AND 1000000000000)
);
--> statement-breakpoint
CREATE TABLE "product_analytics_revenue_inbox" (
	"id" text COLLATE "C" PRIMARY KEY,
	"source_id" text COLLATE "C" NOT NULL,
	"project_id" text COLLATE "C" NOT NULL,
	"event_id" text NOT NULL,
	"payload_hash" text NOT NULL,
	"payload" jsonb NOT NULL,
	"received_at" timestamp DEFAULT now() NOT NULL,
	"expires_at" timestamp NOT NULL,
	CONSTRAINT "product_analytics_revenue_inbox_source_event" UNIQUE("source_id","event_id")
);
--> statement-breakpoint
CREATE TABLE "product_analytics_revenue_outbox" (
	"inbox_id" text COLLATE "C" PRIMARY KEY,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "product_analytics_revenue_source" (
	"id" text COLLATE "C" PRIMARY KEY,
	"project_id" text COLLATE "C" NOT NULL,
	"name" text NOT NULL,
	"signing_secret" text NOT NULL,
	"lawful_basis_acknowledged_at" timestamp NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"revoked_at" timestamp
);
--> statement-breakpoint
ALTER TABLE "product_analytics_budget" DROP CONSTRAINT "product_analytics_budget_nPQersVOvBC0_fkey";--> statement-breakpoint
CREATE INDEX "product_analytics_revenue_fact_project_time_idx" ON "product_analytics_revenue_fact" ("project_id","occurred_at");--> statement-breakpoint
CREATE INDEX "product_analytics_revenue_fact_expiry_idx" ON "product_analytics_revenue_fact" ("expires_at");--> statement-breakpoint
CREATE INDEX "product_analytics_revenue_inbox_expiry_idx" ON "product_analytics_revenue_inbox" ("expires_at");--> statement-breakpoint
CREATE INDEX "product_analytics_revenue_outbox_created_idx" ON "product_analytics_revenue_outbox" ("created_at");--> statement-breakpoint
CREATE INDEX "product_analytics_revenue_source_project_idx" ON "product_analytics_revenue_source" ("project_id");--> statement-breakpoint
ALTER TABLE "product_analytics_budget" ADD CONSTRAINT "product_analytics_budget_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "product_analytics_revenue_fact" ADD CONSTRAINT "product_analytics_revenue_fact_5Mgsykk8XJYM_fkey" FOREIGN KEY ("source_id") REFERENCES "product_analytics_revenue_source"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "product_analytics_revenue_fact" ADD CONSTRAINT "product_analytics_revenue_fact_RMoGWtriucVO_fkey" FOREIGN KEY ("project_id") REFERENCES "product_analytics_config"("project_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "product_analytics_revenue_inbox" ADD CONSTRAINT "product_analytics_revenue_inbox_uwgHyyDdKjPo_fkey" FOREIGN KEY ("source_id") REFERENCES "product_analytics_revenue_source"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "product_analytics_revenue_inbox" ADD CONSTRAINT "product_analytics_revenue_inbox_wDj0clKmv4i6_fkey" FOREIGN KEY ("project_id") REFERENCES "product_analytics_config"("project_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "product_analytics_revenue_outbox" ADD CONSTRAINT "product_analytics_revenue_outbox_8oVTDDXxc8rT_fkey" FOREIGN KEY ("inbox_id") REFERENCES "product_analytics_revenue_inbox"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "product_analytics_revenue_source" ADD CONSTRAINT "product_analytics_revenue_source_mLVyfZ1gPCPB_fkey" FOREIGN KEY ("project_id") REFERENCES "product_analytics_config"("project_id") ON DELETE CASCADE;
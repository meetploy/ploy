CREATE TABLE "product_analytics_deleted_event" (
	"project_id" text COLLATE "C",
	"scope" text,
	"event_id" text,
	"deleted_at" timestamp DEFAULT now() NOT NULL,
	"expires_at" timestamp NOT NULL,
	CONSTRAINT "product_analytics_deleted_event_pkey" PRIMARY KEY("project_id","scope","event_id")
);
--> statement-breakpoint
CREATE TABLE "product_analytics_deletion" (
	"id" text COLLATE "C" PRIMARY KEY,
	"project_id" text COLLATE "C" NOT NULL,
	"user_id" text NOT NULL,
	"kind" text NOT NULL,
	"filter" jsonb NOT NULL,
	"deleted" integer NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "product_analytics_deletion_kind" CHECK ("kind" IN ('event', 'revenue'))
);
--> statement-breakpoint
CREATE INDEX "product_analytics_deleted_event_expiry_idx" ON "product_analytics_deleted_event" ("expires_at");--> statement-breakpoint
CREATE INDEX "product_analytics_deletion_project_idx" ON "product_analytics_deletion" ("project_id","created_at");--> statement-breakpoint
ALTER TABLE "product_analytics_deleted_event" ADD CONSTRAINT "product_analytics_deleted_event_TdMg5F26IWcl_fkey" FOREIGN KEY ("project_id") REFERENCES "product_analytics_config"("project_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "product_analytics_deletion" ADD CONSTRAINT "product_analytics_deletion_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE CASCADE;
ALTER TABLE "product_analytics_config" ADD COLUMN "auth_identity_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "product_analytics_event" ADD COLUMN "actor_id" text;
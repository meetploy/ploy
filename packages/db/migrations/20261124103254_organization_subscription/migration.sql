ALTER TABLE "organization" ADD COLUMN "stripe_customer_id" text;--> statement-breakpoint
ALTER TABLE "organization" ADD COLUMN "stripe_subscription_id" text;--> statement-breakpoint
ALTER TABLE "organization" ADD COLUMN "subscription_status" text;--> statement-breakpoint
ALTER TABLE "organization" ADD COLUMN "trial_ends_at" timestamp;--> statement-breakpoint
ALTER TABLE "organization" ADD COLUMN "activated_at" timestamp;--> statement-breakpoint
-- Organizations that existed before payment was required keep working.
UPDATE "organization" SET "activated_at" = "created_at";
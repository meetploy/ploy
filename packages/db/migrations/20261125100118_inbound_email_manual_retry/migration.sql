ALTER TABLE "email_inbound" ADD COLUMN "limit_deferrals" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "email_inbound" ADD COLUMN "manual_retries" integer DEFAULT 0 NOT NULL;
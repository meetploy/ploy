CREATE TYPE "email_dmarc_policy" AS ENUM('auto', 'none', 'quarantine', 'reject');--> statement-breakpoint
ALTER TABLE "email_domain" ADD COLUMN "dmarc_policy" "email_dmarc_policy" DEFAULT 'auto'::"email_dmarc_policy" NOT NULL;--> statement-breakpoint
ALTER TABLE "email_domain" ADD COLUMN "dmarc_senders" jsonb;
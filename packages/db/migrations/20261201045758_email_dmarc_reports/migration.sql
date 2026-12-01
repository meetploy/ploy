CREATE TYPE "email_dmarc_message_status" AS ENUM('received', 'processed', 'failed');--> statement-breakpoint
CREATE TABLE "email_dmarc_message" (
	"id" text COLLATE "C" PRIMARY KEY,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"email_domain_id" text COLLATE "C" NOT NULL,
	"ses_message_id" text NOT NULL,
	"from_address" text,
	"s3_bucket" text NOT NULL,
	"s3_key" text NOT NULL,
	"status" "email_dmarc_message_status" DEFAULT 'received'::"email_dmarc_message_status" NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp,
	"reports" integer DEFAULT 0 NOT NULL,
	"error" text,
	"processed_at" timestamp
);
--> statement-breakpoint
CREATE TABLE "email_dmarc_report" (
	"id" text COLLATE "C" PRIMARY KEY,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"email_domain_id" text COLLATE "C" NOT NULL,
	"reporter_org" text NOT NULL,
	"reporter_email" text,
	"report_id" text NOT NULL,
	"begin_at" timestamp NOT NULL,
	"end_at" timestamp NOT NULL,
	"policy_domain" text NOT NULL,
	"policy" text NOT NULL,
	"subdomain_policy" text,
	"pct" integer,
	"adkim" text,
	"aspf" text,
	"message_count" integer NOT NULL,
	"pass_count" integer NOT NULL,
	"records" jsonb NOT NULL
);
--> statement-breakpoint
ALTER TABLE "email_domain" ADD COLUMN "dmarc_reports_enabled" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "email_domain" ADD COLUMN "dmarc_ready_notified_at" timestamp;--> statement-breakpoint
ALTER TABLE "email_domain" ADD COLUMN "dmarc_report_token" text DEFAULT substr(md5(gen_random_uuid()::text), 1, 20) NOT NULL;--> statement-breakpoint
ALTER TABLE "email_domain" ADD CONSTRAINT "email_domain_dmarc_report_token_key" UNIQUE("dmarc_report_token");--> statement-breakpoint
CREATE UNIQUE INDEX "email_dmarc_message_ses_domain_unique" ON "email_dmarc_message" ("ses_message_id","email_domain_id");--> statement-breakpoint
CREATE INDEX "email_dmarc_message_status_next_attempt_idx" ON "email_dmarc_message" ("status","next_attempt_at");--> statement-breakpoint
CREATE INDEX "email_dmarc_message_domain_created_idx" ON "email_dmarc_message" ("email_domain_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "email_dmarc_report_reporter_unique" ON "email_dmarc_report" ("email_domain_id","reporter_org","report_id");--> statement-breakpoint
CREATE INDEX "email_dmarc_report_domain_end_idx" ON "email_dmarc_report" ("email_domain_id","end_at");--> statement-breakpoint
CREATE INDEX "email_dmarc_report_end_idx" ON "email_dmarc_report" ("end_at");--> statement-breakpoint
ALTER TABLE "email_dmarc_message" ADD CONSTRAINT "email_dmarc_message_email_domain_id_email_domain_id_fkey" FOREIGN KEY ("email_domain_id") REFERENCES "email_domain"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "email_dmarc_report" ADD CONSTRAINT "email_dmarc_report_email_domain_id_email_domain_id_fkey" FOREIGN KEY ("email_domain_id") REFERENCES "email_domain"("id") ON DELETE CASCADE;
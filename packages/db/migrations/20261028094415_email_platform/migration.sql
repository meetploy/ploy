CREATE TYPE "email_access_status" AS ENUM('requested', 'approved', 'rejected', 'suspended');--> statement-breakpoint
CREATE TYPE "email_domain_kind" AS ENUM('platform', 'custom');--> statement-breakpoint
CREATE TYPE "email_domain_status" AS ENUM('pending', 'verified', 'failed');--> statement-breakpoint
CREATE TYPE "email_message_status" AS ENUM('sent', 'delivered', 'bounced', 'complained', 'rejected', 'failed');--> statement-breakpoint
CREATE TYPE "email_purpose" AS ENUM('auth', 'worker');--> statement-breakpoint
CREATE TYPE "email_suppression_reason" AS ENUM('bounce', 'complaint', 'manual');--> statement-breakpoint
CREATE TABLE "email_access" (
	"id" text COLLATE "C" PRIMARY KEY,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL UNIQUE,
	"status" "email_access_status" DEFAULT 'requested'::"email_access_status" NOT NULL,
	"use_case" text NOT NULL,
	"requested_by_user_id" text COLLATE "C",
	"reviewed_by_user_id" text COLLATE "C",
	"reviewed_at" timestamp,
	"review_note" text,
	"project_daily_limit" integer DEFAULT 500 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "email_domain" (
	"id" text COLLATE "C" PRIMARY KEY,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL,
	"domain" text NOT NULL UNIQUE,
	"kind" "email_domain_kind" NOT NULL,
	"status" "email_domain_status" DEFAULT 'pending'::"email_domain_status" NOT NULL,
	"dkim_tokens" text[] DEFAULT '{}'::text[] NOT NULL,
	"mail_from_domain" text,
	"verified_at" timestamp,
	"last_checked_at" timestamp,
	"last_error" text
);
--> statement-breakpoint
CREATE TABLE "email_message" (
	"id" text COLLATE "C" PRIMARY KEY,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL,
	"project_id" text COLLATE "C",
	"email_domain_id" text COLLATE "C",
	"purpose" "email_purpose" NOT NULL,
	"from_address" text NOT NULL,
	"to_address" text NOT NULL,
	"subject" text NOT NULL,
	"status" "email_message_status" DEFAULT 'sent'::"email_message_status" NOT NULL,
	"provider_message_id" text UNIQUE,
	"error" text
);
--> statement-breakpoint
CREATE TABLE "email_suppression" (
	"id" text COLLATE "C" PRIMARY KEY,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"organization_id" text COLLATE "C",
	"email" text NOT NULL,
	"reason" "email_suppression_reason" NOT NULL,
	"detail" text,
	CONSTRAINT "email_suppression_email_org_unique" UNIQUE NULLS NOT DISTINCT("email","organization_id")
);
--> statement-breakpoint
ALTER TABLE "dns_record" ADD COLUMN "email_domain_id" text COLLATE "C";--> statement-breakpoint
ALTER TABLE "project_auth_binding" ADD COLUMN "email_domain_id" text COLLATE "C";--> statement-breakpoint
ALTER TABLE "project_auth_binding" ADD COLUMN "email_from_local_part" text DEFAULT 'noreply' NOT NULL;--> statement-breakpoint
ALTER TABLE "project_auth_binding" ADD COLUMN "email_from_name" text;--> statement-breakpoint
CREATE INDEX "email_access_status_idx" ON "email_access" ("status");--> statement-breakpoint
CREATE INDEX "email_domain_org_id_idx" ON "email_domain" ("organization_id");--> statement-breakpoint
CREATE INDEX "email_domain_status_idx" ON "email_domain" ("status");--> statement-breakpoint
CREATE INDEX "email_message_org_created_idx" ON "email_message" ("organization_id","created_at");--> statement-breakpoint
CREATE INDEX "email_message_project_created_idx" ON "email_message" ("project_id","created_at");--> statement-breakpoint
ALTER TABLE "dns_record" ADD CONSTRAINT "dns_record_email_domain_id_email_domain_id_fkey" FOREIGN KEY ("email_domain_id") REFERENCES "email_domain"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "email_access" ADD CONSTRAINT "email_access_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "email_access" ADD CONSTRAINT "email_access_requested_by_user_id_user_id_fkey" FOREIGN KEY ("requested_by_user_id") REFERENCES "user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "email_access" ADD CONSTRAINT "email_access_reviewed_by_user_id_user_id_fkey" FOREIGN KEY ("reviewed_by_user_id") REFERENCES "user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "email_domain" ADD CONSTRAINT "email_domain_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "email_message" ADD CONSTRAINT "email_message_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "email_message" ADD CONSTRAINT "email_message_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "email_message" ADD CONSTRAINT "email_message_email_domain_id_email_domain_id_fkey" FOREIGN KEY ("email_domain_id") REFERENCES "email_domain"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "email_suppression" ADD CONSTRAINT "email_suppression_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_auth_binding" ADD CONSTRAINT "project_auth_binding_email_domain_id_email_domain_id_fkey" FOREIGN KEY ("email_domain_id") REFERENCES "email_domain"("id") ON DELETE SET NULL;
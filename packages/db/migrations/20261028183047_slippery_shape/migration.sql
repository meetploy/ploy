CREATE TYPE "email_inbound_status" AS ENUM('received', 'delivered', 'rejected', 'failed', 'dropped');--> statement-breakpoint
CREATE TABLE "email_inbound" (
	"id" text COLLATE "C" PRIMARY KEY,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL,
	"project_id" text COLLATE "C",
	"ses_message_id" text NOT NULL,
	"recipient" text NOT NULL,
	"envelope_from" text NOT NULL,
	"from_address" text,
	"reply_to" text,
	"message_id" text,
	"subject" text DEFAULT '' NOT NULL,
	"s3_bucket" text,
	"s3_key" text,
	"size" integer,
	"status" "email_inbound_status" DEFAULT 'received'::"email_inbound_status" NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp,
	"reject_reason" text,
	"error" text,
	"delivered_at" timestamp
);
--> statement-breakpoint
CREATE TABLE "email_route" (
	"id" text COLLATE "C" PRIMARY KEY,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL,
	"project_id" text COLLATE "C" NOT NULL,
	"pattern" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "project_email_binding" (
	"id" text COLLATE "C" PRIMARY KEY,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"project_id" text COLLATE "C" NOT NULL UNIQUE,
	"binding_name" text,
	"from_address" text,
	"allowed_from" text[] DEFAULT '{}'::text[] NOT NULL
);
--> statement-breakpoint
ALTER TABLE "email_message" DROP CONSTRAINT "email_message_provider_message_id_key";--> statement-breakpoint
ALTER TABLE "email_domain" ADD COLUMN "receiving_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "email_inbound_message_recipient_unique" ON "email_inbound" ("ses_message_id","recipient");--> statement-breakpoint
CREATE INDEX "email_inbound_org_created_idx" ON "email_inbound" ("organization_id","created_at");--> statement-breakpoint
CREATE INDEX "email_inbound_status_next_attempt_idx" ON "email_inbound" ("status","next_attempt_at");--> statement-breakpoint
CREATE UNIQUE INDEX "email_message_provider_message_recipient_unique" ON "email_message" ("provider_message_id","to_address");--> statement-breakpoint
CREATE UNIQUE INDEX "email_route_org_pattern_unique" ON "email_route" ("organization_id","pattern");--> statement-breakpoint
CREATE INDEX "email_route_project_id_idx" ON "email_route" ("project_id");--> statement-breakpoint
ALTER TABLE "email_inbound" ADD CONSTRAINT "email_inbound_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "email_inbound" ADD CONSTRAINT "email_inbound_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "email_route" ADD CONSTRAINT "email_route_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "email_route" ADD CONSTRAINT "email_route_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_email_binding" ADD CONSTRAINT "project_email_binding_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE CASCADE;
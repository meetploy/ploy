CREATE TABLE "email_delivery_notification" (
	"id" text COLLATE "C" PRIMARY KEY,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL,
	"project_id" text COLLATE "C",
	"inbound_id" text COLLATE "C" NOT NULL,
	"kind" text NOT NULL,
	"reason" text,
	"dedupe_key" text NOT NULL UNIQUE,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp DEFAULT now() NOT NULL,
	"last_error" text,
	"provider_message_id" text,
	"sent_at" timestamp
);
--> statement-breakpoint
ALTER TABLE "email_inbound" ADD COLUMN "ses_received_at" timestamp;--> statement-breakpoint
ALTER TABLE "email_inbound" ADD COLUMN "failure_notifications_allowed" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "email_message" ADD COLUMN "inbound_id" text COLLATE "C";--> statement-breakpoint
CREATE INDEX "email_delivery_notification_inbound_id_idx" ON "email_delivery_notification" ("inbound_id");--> statement-breakpoint
CREATE INDEX "email_delivery_notification_status_next_attempt_idx" ON "email_delivery_notification" ("status","next_attempt_at");--> statement-breakpoint
ALTER TABLE "email_delivery_notification" ADD CONSTRAINT "email_delivery_notification_WatsEzEwQpoP_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "email_delivery_notification" ADD CONSTRAINT "email_delivery_notification_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "email_delivery_notification" ADD CONSTRAINT "email_delivery_notification_inbound_id_email_inbound_id_fkey" FOREIGN KEY ("inbound_id") REFERENCES "email_inbound"("id") ON DELETE CASCADE;
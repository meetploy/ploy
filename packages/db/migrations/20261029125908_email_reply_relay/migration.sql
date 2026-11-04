ALTER TYPE "email_inbound_status" ADD VALUE 'relayed';--> statement-breakpoint
CREATE TABLE "email_reply_relay" (
	"id" text COLLATE "C" PRIMARY KEY,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL,
	"project_id" text COLLATE "C" NOT NULL,
	"address" text NOT NULL UNIQUE,
	"sender" text NOT NULL,
	"replier" text NOT NULL,
	"recipient" text NOT NULL,
	"in_reply_to" text,
	"references" text,
	"expires_at" timestamp NOT NULL
);
--> statement-breakpoint
CREATE INDEX "email_reply_relay_project_id_idx" ON "email_reply_relay" ("project_id");--> statement-breakpoint
CREATE INDEX "email_reply_relay_expires_at_idx" ON "email_reply_relay" ("expires_at");--> statement-breakpoint
ALTER TABLE "email_reply_relay" ADD CONSTRAINT "email_reply_relay_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "email_reply_relay" ADD CONSTRAINT "email_reply_relay_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE CASCADE;
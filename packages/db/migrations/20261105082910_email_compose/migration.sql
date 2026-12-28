CREATE TABLE "email_compose_dispatch" (
	"id" text COLLATE "C" PRIMARY KEY,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"project_id" text COLLATE "C" NOT NULL,
	"inbound_id" text COLLATE "C" NOT NULL,
	"dedupe_key" text NOT NULL UNIQUE,
	"status" text DEFAULT 'sending' NOT NULL,
	"provider_message_id" text
);
--> statement-breakpoint
ALTER TABLE "project_email_binding" ADD COLUMN "compose" jsonb;--> statement-breakpoint
ALTER TABLE "email_compose_dispatch" ADD CONSTRAINT "email_compose_dispatch_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "email_compose_dispatch" ADD CONSTRAINT "email_compose_dispatch_inbound_id_email_inbound_id_fkey" FOREIGN KEY ("inbound_id") REFERENCES "email_inbound"("id") ON DELETE CASCADE;
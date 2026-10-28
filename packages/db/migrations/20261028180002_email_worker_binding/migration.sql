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
CREATE UNIQUE INDEX "email_message_provider_message_recipient_unique" ON "email_message" ("provider_message_id","to_address");--> statement-breakpoint
ALTER TABLE "project_email_binding" ADD CONSTRAINT "project_email_binding_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE CASCADE;
ALTER TABLE "project_auth_binding" ADD COLUMN "email_code_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "project_auth_binding" ADD COLUMN "email_templates" jsonb;
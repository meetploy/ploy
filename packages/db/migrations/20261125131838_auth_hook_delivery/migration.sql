CREATE TABLE "auth_hook_delivery" (
	"id" text COLLATE "C" PRIMARY KEY,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"project_id" text COLLATE "C" NOT NULL,
	"deployment_id" text NOT NULL,
	"host" text NOT NULL,
	"hook" text NOT NULL,
	"event" jsonb NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp,
	"failed_at" timestamp,
	"error" text
);
--> statement-breakpoint
CREATE INDEX "auth_hook_delivery_project_id_idx" ON "auth_hook_delivery" ("project_id");--> statement-breakpoint
CREATE INDEX "auth_hook_delivery_next_attempt_idx" ON "auth_hook_delivery" ("next_attempt_at");--> statement-breakpoint
CREATE INDEX "auth_hook_delivery_failed_at_idx" ON "auth_hook_delivery" ("failed_at");--> statement-breakpoint
ALTER TABLE "auth_hook_delivery" ADD CONSTRAINT "auth_hook_delivery_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE CASCADE;
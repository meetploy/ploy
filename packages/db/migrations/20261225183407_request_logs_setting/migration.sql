CREATE TYPE "request_logs" AS ENUM('full', 'off');--> statement-breakpoint
CREATE TABLE "project_request_logs_change" (
	"id" text COLLATE "C" PRIMARY KEY,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"project_id" text COLLATE "C" NOT NULL,
	"user_id" text COLLATE "C",
	"old_value" "request_logs" NOT NULL,
	"new_value" "request_logs" NOT NULL
);
--> statement-breakpoint
ALTER TABLE "project" ADD COLUMN "request_logs" "request_logs" DEFAULT 'full'::"request_logs" NOT NULL;--> statement-breakpoint
CREATE INDEX "project_request_logs_change_project_id_created_at_idx" ON "project_request_logs_change" ("project_id","created_at");--> statement-breakpoint
CREATE INDEX "project_request_logs_change_user_id_idx" ON "project_request_logs_change" ("user_id");--> statement-breakpoint
ALTER TABLE "project_request_logs_change" ADD CONSTRAINT "project_request_logs_change_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_request_logs_change" ADD CONSTRAINT "project_request_logs_change_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE SET NULL;
CREATE TABLE "project_request_logs_cleanup" (
	"project_id" text COLLATE "C" PRIMARY KEY,
	"started_at" timestamp NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"before" timestamp,
	"step" text,
	"position" jsonb,
	"run_after" timestamp NOT NULL,
	"rows" bigint DEFAULT 0 NOT NULL,
	"last_error" text,
	"completed_at" timestamp
);
--> statement-breakpoint
ALTER TABLE "live_log_sequence" ADD COLUMN "first" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX "project_request_logs_cleanup_open_idx" ON "project_request_logs_cleanup" ("run_after") WHERE "completed_at" is null;--> statement-breakpoint
ALTER TABLE "project_request_logs_cleanup" ADD CONSTRAINT "project_request_logs_cleanup_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE CASCADE;
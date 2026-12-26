CREATE TABLE "project_request_logs_cleanup_row" (
	"project_id" text COLLATE "C",
	"kind" text,
	"id" text COLLATE "C",
	CONSTRAINT "project_request_logs_cleanup_row_pkey" PRIMARY KEY("project_id","kind","id")
);
--> statement-breakpoint
ALTER TABLE "project_request_logs_cleanup" ADD COLUMN "waiting_work" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "project_request_logs_cleanup_row" ADD CONSTRAINT "project_request_logs_cleanup_row_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE CASCADE;
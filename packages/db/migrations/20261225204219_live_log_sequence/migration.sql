CREATE TABLE "live_log_sequence" (
	"deployment_id" text COLLATE "C" PRIMARY KEY,
	"last" bigint NOT NULL
);
--> statement-breakpoint
ALTER TABLE "live_log" ADD COLUMN "sequence" bigint;--> statement-breakpoint
ALTER TABLE "project_error_alert_settings" ADD COLUMN "hour_scan" jsonb;
ALTER TABLE "project_analytics_hourly" ADD COLUMN "sessions" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "project_analytics_hourly" ADD COLUMN "multi_page_sessions" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "request_log" ADD COLUMN "is_pageview" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "request_log" ADD COLUMN "new_visitor" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "request_log" ADD COLUMN "session_pageview" integer;
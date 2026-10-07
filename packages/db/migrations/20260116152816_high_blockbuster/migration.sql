CREATE TABLE "project_analytics_hourly" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"period_start" timestamp NOT NULL,
	"project_id" text NOT NULL,
	"deployment_id" text NOT NULL,
	"total_requests" integer DEFAULT 0 NOT NULL,
	"unique_visitors" integer DEFAULT 0 NOT NULL,
	"pageviews" integer DEFAULT 0 NOT NULL,
	"errors" integer DEFAULT 0 NOT NULL,
	"request_errors" integer DEFAULT 0 NOT NULL,
	"live_log_errors" integer DEFAULT 0 NOT NULL,
	"total_request_size" bigint DEFAULT 0 NOT NULL,
	"total_response_size" bigint DEFAULT 0 NOT NULL,
	"avg_wall_time" real,
	"max_wall_time" real,
	"content_type_breakdown" jsonb,
	"origin_breakdown" jsonb,
	"path_breakdown" jsonb,
	"status_code_breakdown" jsonb,
	"processed_at" timestamp
);
--> statement-breakpoint
ALTER TABLE "request_log" ADD COLUMN "response_content_type" text;--> statement-breakpoint
ALTER TABLE "request_log" ADD COLUMN "origin" text;--> statement-breakpoint
ALTER TABLE "request_log" ADD COLUMN "request_size" integer;--> statement-breakpoint
ALTER TABLE "request_log" ADD COLUMN "response_size" integer;--> statement-breakpoint
ALTER TABLE "request_log" ADD COLUMN "visitor_hash" text;--> statement-breakpoint
ALTER TABLE "project_analytics_hourly" ADD CONSTRAINT "project_analytics_hourly_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_analytics_hourly" ADD CONSTRAINT "project_analytics_hourly_deployment_id_deployment_id_fk" FOREIGN KEY ("deployment_id") REFERENCES "public"."deployment"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "project_analytics_hourly_project_idx" ON "project_analytics_hourly" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "project_analytics_hourly_deployment_idx" ON "project_analytics_hourly" USING btree ("deployment_id");--> statement-breakpoint
CREATE INDEX "project_analytics_hourly_period_idx" ON "project_analytics_hourly" USING btree ("period_start");--> statement-breakpoint
CREATE INDEX "project_analytics_hourly_project_period_idx" ON "project_analytics_hourly" USING btree ("project_id","period_start");--> statement-breakpoint
CREATE INDEX "request_log_visitor_hash_idx" ON "request_log" USING btree ("visitor_hash");--> statement-breakpoint
CREATE INDEX "request_log_timestamp_deployment_idx" ON "request_log" USING btree ("timestamp","deployment_id");
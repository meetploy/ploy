-- Fail fast instead of queueing: an ACCESS EXCLUSIVE request blocks every
-- writer that arrives behind it, so waiting on a busy table is worse than
-- aborting. Migrations run at API startup, so a failure here simply retries on
-- the next pod start rather than stalling ingest.
SET lock_timeout = '10s';--> statement-breakpoint
CREATE TABLE "analytics_breakdown" (
	"deployment_id" text COLLATE "C" NOT NULL,
	"period_start" timestamp NOT NULL,
	"dimension" text NOT NULL,
	"key" text NOT NULL,
	"count" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "analytics_breakdown_deployment_id_period_start_dimension_key_pk" PRIMARY KEY("deployment_id","period_start","dimension","key")
);
--> statement-breakpoint
CREATE TABLE "analytics_cursor" (
	"id" text COLLATE "C" PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"last_request_log_at" timestamp,
	"last_live_log_at" timestamp,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "analytics_cursor_name_unique" UNIQUE("name")
);
--> statement-breakpoint
CREATE TABLE "analytics_visitor" (
	"deployment_id" text COLLATE "C" NOT NULL,
	"period_start" timestamp NOT NULL,
	"visitor_hash" text NOT NULL,
	CONSTRAINT "analytics_visitor_deployment_id_period_start_visitor_hash_pk" PRIMARY KEY("deployment_id","period_start","visitor_hash")
);
--> statement-breakpoint
ALTER TABLE "db_usage_log" ADD COLUMN "billed_at" timestamp DEFAULT '2026-08-10 00:00:00'::timestamp;--> statement-breakpoint
ALTER TABLE "db_usage_log" ALTER COLUMN "billed_at" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "internal_usage_log" ADD COLUMN "billed_at" timestamp DEFAULT '2026-08-10 00:00:00'::timestamp;--> statement-breakpoint
ALTER TABLE "internal_usage_log" ALTER COLUMN "billed_at" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "live_log" ADD COLUMN "billed_at" timestamp DEFAULT '2026-08-10 00:00:00'::timestamp;--> statement-breakpoint
ALTER TABLE "live_log" ALTER COLUMN "billed_at" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "lock" ADD COLUMN "owner" text;--> statement-breakpoint
ALTER TABLE "project_analytics_hourly" ADD COLUMN "sum_wall_time" real DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "request_log" ADD COLUMN "billed_at" timestamp DEFAULT '2026-08-10 00:00:00'::timestamp;--> statement-breakpoint
ALTER TABLE "request_log" ALTER COLUMN "billed_at" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "request_log" ADD COLUMN "is_browser" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "timer_entry" ADD COLUMN "claimed_at" timestamp;--> statement-breakpoint
CREATE INDEX "analytics_breakdown_period_idx" ON "analytics_breakdown" USING btree ("period_start");--> statement-breakpoint
CREATE INDEX "analytics_breakdown_deployment_dimension_idx" ON "analytics_breakdown" USING btree ("deployment_id","dimension");--> statement-breakpoint
CREATE INDEX "analytics_visitor_period_idx" ON "analytics_visitor" USING btree ("period_start");--> statement-breakpoint
CREATE INDEX "db_usage_log_billed_at_idx" ON "db_usage_log" USING btree ("billed_at");--> statement-breakpoint
CREATE INDEX "internal_usage_log_billed_at_idx" ON "internal_usage_log" USING btree ("billed_at");--> statement-breakpoint
CREATE INDEX "live_log_billed_at_idx" ON "live_log" USING btree ("billed_at");--> statement-breakpoint
CREATE INDEX "organization_status_idx" ON "organization" USING btree ("status");--> statement-breakpoint
CREATE INDEX "organization_plan_idx" ON "organization" USING btree ("plan");--> statement-breakpoint
CREATE INDEX "project_status_idx" ON "project" USING btree ("status");--> statement-breakpoint
CREATE INDEX "request_log_billed_at_idx" ON "request_log" USING btree ("billed_at");--> statement-breakpoint
CREATE INDEX "workflow_execution_status_started_at_idx" ON "workflow_execution" USING btree ("status","started_at");--> statement-breakpoint
CREATE INDEX "workflow_execution_status_created_at_idx" ON "workflow_execution" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "workflow_step_execution_status_created_at_idx" ON "workflow_step_execution" USING btree ("status","created_at");--> statement-breakpoint
ALTER TABLE "project_analytics_hourly" DROP COLUMN "avg_wall_time";--> statement-breakpoint
ALTER TABLE "project_analytics_hourly" DROP COLUMN "content_type_breakdown";--> statement-breakpoint
ALTER TABLE "project_analytics_hourly" DROP COLUMN "origin_breakdown";--> statement-breakpoint
ALTER TABLE "project_analytics_hourly" DROP COLUMN "path_breakdown";--> statement-breakpoint
ALTER TABLE "project_analytics_hourly" DROP COLUMN "status_code_breakdown";--> statement-breakpoint
INSERT INTO "analytics_cursor" ("id", "name", "last_request_log_at", "last_live_log_at")
VALUES (gen_random_uuid()::text, 'analytics-hourly', now(), now())
ON CONFLICT ("name") DO NOTHING;--> statement-breakpoint
DELETE FROM "github_pr_comment" a
USING "github_pr_comment" b
WHERE a."repository_id" = b."repository_id"
	AND a."pr_number" = b."pr_number"
	AND a."branch" = b."branch"
	AND (a."updated_at" < b."updated_at" OR (a."updated_at" = b."updated_at" AND a."id" < b."id"));--> statement-breakpoint
DELETE FROM "project_analytics_hourly" a
USING "project_analytics_hourly" b
WHERE a."project_id" = b."project_id"
	AND a."deployment_id" = b."deployment_id"
	AND a."period_start" = b."period_start"
	AND (a."updated_at" < b."updated_at" OR (a."updated_at" = b."updated_at" AND a."id" < b."id"));--> statement-breakpoint
ALTER TABLE "github_pr_comment" ADD CONSTRAINT "github_pr_comment_repo_pr_branch_unique" UNIQUE("repository_id","pr_number","branch");--> statement-breakpoint
ALTER TABLE "project_analytics_hourly" ADD CONSTRAINT "project_analytics_hourly_bucket_unique" UNIQUE("project_id","deployment_id","period_start");
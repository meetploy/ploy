CREATE TABLE "project_alert_channel" (
	"id" text COLLATE "C" PRIMARY KEY,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"project_id" text COLLATE "C" NOT NULL,
	"type" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"config" jsonb NOT NULL,
	"last_notified_at" timestamp
);
--> statement-breakpoint
CREATE TABLE "project_alert_usage" (
	"channel_id" text COLLATE "C",
	"day" text,
	"sent" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "project_alert_usage_pkey" PRIMARY KEY("channel_id","day"),
	CONSTRAINT "project_alert_usage_sent_check" CHECK ("sent" between 0 and 10)
);
--> statement-breakpoint
CREATE TABLE "project_error_alert" (
	"id" text COLLATE "C" PRIMARY KEY,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"project_id" text COLLATE "C" NOT NULL,
	"issue_id" text COLLATE "C" NOT NULL,
	"channel_id" text COLLATE "C" NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp DEFAULT now() NOT NULL,
	"claimed_at" timestamp,
	"sent_at" timestamp,
	"last_error" text,
	CONSTRAINT "project_error_alert_issue_channel_unique" UNIQUE("issue_id","channel_id")
);
--> statement-breakpoint
CREATE TABLE "project_error_alert_settings" (
	"id" text COLLATE "C" PRIMARY KEY,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"project_id" text COLLATE "C" NOT NULL UNIQUE,
	"enabled" boolean DEFAULT false NOT NULL,
	"daily_limit" integer DEFAULT 5 NOT NULL,
	"ignore_rules" jsonb DEFAULT '[]' NOT NULL,
	"baselined_at" timestamp,
	"scan_cursor" timestamp,
	CONSTRAINT "project_error_alert_settings_daily_limit_check" CHECK ("daily_limit" between 1 and 10)
);
--> statement-breakpoint
CREATE TABLE "project_error_issue" (
	"id" text COLLATE "C" PRIMARY KEY,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"project_id" text COLLATE "C" NOT NULL,
	"fingerprint" text NOT NULL,
	"type" text,
	"value" text NOT NULL,
	"context" text,
	"culprit" text,
	"mechanism" text NOT NULL,
	"path" text,
	"stack" text,
	"deployment_id" text COLLATE "C",
	"trace_id" text,
	"first_seen_at" timestamp NOT NULL,
	"last_seen_at" timestamp NOT NULL,
	"baseline" boolean DEFAULT false NOT NULL,
	"ignored_by" text,
	CONSTRAINT "project_error_issue_project_fingerprint_unique" UNIQUE("project_id","fingerprint")
);
--> statement-breakpoint
CREATE INDEX "project_alert_channel_project_id_idx" ON "project_alert_channel" ("project_id");--> statement-breakpoint
CREATE INDEX "project_error_alert_channel_status_idx" ON "project_error_alert" ("channel_id","status","next_attempt_at");--> statement-breakpoint
CREATE INDEX "project_error_alert_settings_enabled_idx" ON "project_error_alert_settings" ("enabled") WHERE "enabled";--> statement-breakpoint
CREATE INDEX "project_error_issue_project_id_created_at_idx" ON "project_error_issue" ("project_id","created_at");--> statement-breakpoint
ALTER TABLE "project_alert_channel" ADD CONSTRAINT "project_alert_channel_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_alert_usage" ADD CONSTRAINT "project_alert_usage_channel_id_project_alert_channel_id_fkey" FOREIGN KEY ("channel_id") REFERENCES "project_alert_channel"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_error_alert" ADD CONSTRAINT "project_error_alert_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_error_alert" ADD CONSTRAINT "project_error_alert_issue_id_project_error_issue_id_fkey" FOREIGN KEY ("issue_id") REFERENCES "project_error_issue"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_error_alert" ADD CONSTRAINT "project_error_alert_channel_id_project_alert_channel_id_fkey" FOREIGN KEY ("channel_id") REFERENCES "project_alert_channel"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_error_alert_settings" ADD CONSTRAINT "project_error_alert_settings_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_error_issue" ADD CONSTRAINT "project_error_issue_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE CASCADE;
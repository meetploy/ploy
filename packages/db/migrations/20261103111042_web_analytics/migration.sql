CREATE TABLE "web_analytics_event" (
	"project_id" text COLLATE "C",
	"event_id" text,
	"deployment_id" text COLLATE "C" NOT NULL,
	"occurred_at" timestamp NOT NULL,
	"visitor_hash" text NOT NULL,
	"session_id" text NOT NULL,
	"path" text NOT NULL,
	"referrer_host" text,
	"device" text NOT NULL,
	"browser" text NOT NULL,
	"expires_at" timestamp NOT NULL,
	CONSTRAINT "web_analytics_event_pkey" PRIMARY KEY("project_id","event_id")
);
--> statement-breakpoint
CREATE TABLE "web_analytics_session" (
	"project_id" text COLLATE "C",
	"session_id" text,
	"started_at" timestamp NOT NULL,
	"last_seen_at" timestamp NOT NULL,
	"pageviews" integer DEFAULT 1 NOT NULL,
	"entry_path" text NOT NULL,
	"exit_path" text NOT NULL,
	"referrer_host" text,
	"device" text NOT NULL,
	"browser" text NOT NULL,
	"expires_at" timestamp NOT NULL,
	CONSTRAINT "web_analytics_session_pkey" PRIMARY KEY("project_id","session_id")
);
--> statement-breakpoint
CREATE TABLE "web_analytics_site" (
	"project_id" text COLLATE "C" PRIMARY KEY,
	"enabled" boolean DEFAULT false NOT NULL,
	"auto_inject" boolean DEFAULT true NOT NULL,
	"site_token" text NOT NULL UNIQUE,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "web_analytics_event_project_time_idx" ON "web_analytics_event" ("project_id","occurred_at");--> statement-breakpoint
CREATE INDEX "web_analytics_event_expiry_idx" ON "web_analytics_event" ("expires_at");--> statement-breakpoint
CREATE INDEX "web_analytics_session_project_start_idx" ON "web_analytics_session" ("project_id","started_at");--> statement-breakpoint
CREATE INDEX "web_analytics_session_expiry_idx" ON "web_analytics_session" ("expires_at");--> statement-breakpoint
ALTER TABLE "web_analytics_site" ADD CONSTRAINT "web_analytics_site_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE CASCADE;
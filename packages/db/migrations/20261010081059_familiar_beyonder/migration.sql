CREATE TABLE "diagnostic_dead_letter" (
	"id" text PRIMARY KEY,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"reason" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "request_diagnostic" (
	"request_id" text PRIMARY KEY,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"timestamp" timestamp NOT NULL,
	"organization_id" text COLLATE "C",
	"project_id" text COLLATE "C",
	"deployment_id" text COLLATE "C",
	"status_code" integer,
	"edge_observed" boolean DEFAULT false NOT NULL,
	"failed" boolean DEFAULT false NOT NULL,
	"attribution" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "request_diagnostic_event" (
	"id" text PRIMARY KEY,
	"request_id" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"event" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "request_log_correlation" (
	"request_id" text PRIMARY KEY,
	"request_log_id" text COLLATE "C" NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "request_log" ADD COLUMN "request_id" text;--> statement-breakpoint
CREATE INDEX "request_diagnostic_timestamp_idx" ON "request_diagnostic" ("timestamp");--> statement-breakpoint
CREATE INDEX "request_diagnostic_project_timestamp_idx" ON "request_diagnostic" ("project_id","timestamp");--> statement-breakpoint
CREATE INDEX "request_diagnostic_org_timestamp_idx" ON "request_diagnostic" ("organization_id","timestamp");--> statement-breakpoint
CREATE INDEX "request_diagnostic_event_request_idx" ON "request_diagnostic_event" ("request_id");--> statement-breakpoint
CREATE INDEX "request_diagnostic_event_created_idx" ON "request_diagnostic_event" ("created_at");
CREATE TYPE "edge_certificate_state" AS ENUM('waiting_dns', 'issuing', 'synced', 'failed');--> statement-breakpoint
CREATE TABLE "edge_certificate" (
	"id" text COLLATE "C" PRIMARY KEY,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"hostname" text NOT NULL UNIQUE,
	"state" "edge_certificate_state" DEFAULT 'waiting_dns'::"edge_certificate_state" NOT NULL,
	"dns_points_to_edge" boolean DEFAULT false NOT NULL,
	"dns_checked_at" timestamp,
	"next_dns_check_at" timestamp,
	"dns_failures" integer DEFAULT 0 NOT NULL,
	"last_swept_at" timestamp,
	"storage_key" text,
	"storage_generation" text,
	"fingerprint_sha256" text,
	"not_after" timestamp,
	"gcp_certificate_name" text,
	"gcp_map_entry_name" text,
	"last_synced_at" timestamp,
	"last_error" text,
	"removal_requested_at" timestamp
);
--> statement-breakpoint
CREATE INDEX "edge_certificate_next_dns_check_at_idx" ON "edge_certificate" ("next_dns_check_at");--> statement-breakpoint
CREATE INDEX "edge_certificate_state_idx" ON "edge_certificate" ("state");
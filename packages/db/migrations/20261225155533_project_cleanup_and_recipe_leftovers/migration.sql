CREATE TABLE "project_cleanup" (
	"project_id" text COLLATE "C" PRIMARY KEY,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"claim_token" text,
	"waiting_since" timestamp with time zone,
	"storage_deleted_at" timestamp with time zone,
	"last_reason" text
);
--> statement-breakpoint
CREATE TABLE "sandbox_recipe_leftover" (
	"operation_id" text COLLATE "C" PRIMARY KEY,
	"organization_id" text COLLATE "C" NOT NULL,
	"project_id" text COLLATE "C" NOT NULL,
	"provider_org" text,
	"template_name" text,
	"template_snapshot_id" text,
	"template_status" text NOT NULL,
	"builder_sandbox_id" text,
	"builder_status" text NOT NULL,
	"operation_created_at" timestamp NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "sandbox_recipe_leftover_status_check" CHECK ("template_status" IN ('kept', 'none', 'unverified') AND "builder_status" IN ('none', 'unverified'))
);
--> statement-breakpoint
CREATE INDEX "project_cleanup_next_attempt_idx" ON "project_cleanup" ("next_attempt_at");--> statement-breakpoint
ALTER TABLE "project_cleanup" ADD CONSTRAINT "project_cleanup_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE CASCADE;
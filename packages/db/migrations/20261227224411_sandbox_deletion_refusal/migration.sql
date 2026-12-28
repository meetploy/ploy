CREATE TABLE "sandbox_deletion_refusal" (
	"id" text COLLATE "C" PRIMARY KEY,
	"provider" text NOT NULL,
	"handle" text NOT NULL,
	"sandbox_id" text COLLATE "C" NOT NULL,
	"refused_at" timestamp NOT NULL,
	"last_tried_at" timestamp NOT NULL,
	"reported_at" timestamp,
	"resolved_at" timestamp,
	"resolution" text
);
--> statement-breakpoint
CREATE UNIQUE INDEX "sandbox_deletion_refusal_provider_handle_idx" ON "sandbox_deletion_refusal" ("provider","handle");--> statement-breakpoint
CREATE INDEX "sandbox_deletion_refusal_sandbox_id_idx" ON "sandbox_deletion_refusal" ("sandbox_id");--> statement-breakpoint
CREATE INDEX "sandbox_deletion_refusal_open_idx" ON "sandbox_deletion_refusal" ("last_tried_at") WHERE "resolved_at" is null;
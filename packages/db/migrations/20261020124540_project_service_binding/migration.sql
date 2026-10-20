CREATE TABLE "project_service_binding" (
	"id" text COLLATE "C" PRIMARY KEY,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"project_id" text COLLATE "C" NOT NULL,
	"target_project_id" text COLLATE "C" NOT NULL,
	"binding_name" text NOT NULL,
	"target_branch" text
);
--> statement-breakpoint
ALTER TABLE "request_log" ADD COLUMN "caller_deployment_id" text COLLATE "C";--> statement-breakpoint
CREATE INDEX "project_service_binding_project_id_idx" ON "project_service_binding" ("project_id");--> statement-breakpoint
CREATE INDEX "project_service_binding_target_project_id_idx" ON "project_service_binding" ("target_project_id");--> statement-breakpoint
CREATE INDEX "project_service_binding_project_binding_idx" ON "project_service_binding" ("project_id","binding_name");--> statement-breakpoint
ALTER TABLE "project_service_binding" ADD CONSTRAINT "project_service_binding_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_service_binding" ADD CONSTRAINT "project_service_binding_target_project_id_project_id_fkey" FOREIGN KEY ("target_project_id") REFERENCES "project"("id") ON DELETE CASCADE;
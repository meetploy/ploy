CREATE TABLE "file_storage" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"name" text NOT NULL,
	"organization_id" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "project_file_storage_binding" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"project_id" text NOT NULL,
	"file_storage_id" text NOT NULL,
	"binding_name" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "file_storage" ADD CONSTRAINT "file_storage_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_file_storage_binding" ADD CONSTRAINT "project_file_storage_binding_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_file_storage_binding" ADD CONSTRAINT "project_file_storage_binding_file_storage_id_file_storage_id_fk" FOREIGN KEY ("file_storage_id") REFERENCES "public"."file_storage"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "file_storage_organization_id_idx" ON "file_storage" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "file_storage_org_name_idx" ON "file_storage" USING btree ("organization_id","name");--> statement-breakpoint
CREATE INDEX "project_file_storage_binding_project_id_idx" ON "project_file_storage_binding" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "project_file_storage_binding_fs_id_idx" ON "project_file_storage_binding" USING btree ("file_storage_id");--> statement-breakpoint
CREATE INDEX "project_file_storage_binding_project_binding_idx" ON "project_file_storage_binding" USING btree ("project_id","binding_name");
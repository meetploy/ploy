CREATE TABLE "project_state_binding" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"project_id" text NOT NULL,
	"state_id" text NOT NULL,
	"binding_name" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "state" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"name" text NOT NULL,
	"organization_id" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "project_state_binding" ADD CONSTRAINT "project_state_binding_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_state_binding" ADD CONSTRAINT "project_state_binding_state_id_state_id_fk" FOREIGN KEY ("state_id") REFERENCES "public"."state"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "state" ADD CONSTRAINT "state_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "project_state_binding_project_id_idx" ON "project_state_binding" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "project_state_binding_state_id_idx" ON "project_state_binding" USING btree ("state_id");--> statement-breakpoint
CREATE INDEX "project_state_binding_project_binding_idx" ON "project_state_binding" USING btree ("project_id","binding_name");--> statement-breakpoint
CREATE INDEX "state_organization_id_idx" ON "state" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "state_org_name_idx" ON "state" USING btree ("organization_id","name");
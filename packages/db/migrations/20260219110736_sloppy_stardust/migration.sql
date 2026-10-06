CREATE TABLE "project_auth_binding" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"project_id" text NOT NULL,
	"database_id" text NOT NULL,
	"binding_name" text NOT NULL,
	"jwt_secret" text NOT NULL,
	"access_token_expiry" integer DEFAULT 3600 NOT NULL,
	"refresh_token_expiry" integer DEFAULT 2592000 NOT NULL,
	"allow_signups" boolean DEFAULT true NOT NULL,
	"require_email_verification" boolean DEFAULT false NOT NULL,
	"require_name" boolean DEFAULT false NOT NULL,
	CONSTRAINT "project_auth_binding_project_unique" UNIQUE("project_id")
);
--> statement-breakpoint
ALTER TABLE "project_auth_binding" ADD CONSTRAINT "project_auth_binding_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_auth_binding" ADD CONSTRAINT "project_auth_binding_database_id_database_id_fk" FOREIGN KEY ("database_id") REFERENCES "public"."database"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "project_auth_binding_project_id_idx" ON "project_auth_binding" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "project_auth_binding_database_id_idx" ON "project_auth_binding" USING btree ("database_id");
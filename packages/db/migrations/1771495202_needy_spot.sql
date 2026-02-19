CREATE TABLE "cache" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"name" text NOT NULL,
	"organization_id" text NOT NULL
);
--> statement-breakpoint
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
CREATE TABLE "project_cache_binding" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"project_id" text NOT NULL,
	"cache_id" text NOT NULL,
	"binding_name" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "cache" ADD CONSTRAINT "cache_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_auth_binding" ADD CONSTRAINT "project_auth_binding_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_auth_binding" ADD CONSTRAINT "project_auth_binding_database_id_database_id_fk" FOREIGN KEY ("database_id") REFERENCES "public"."database"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_cache_binding" ADD CONSTRAINT "project_cache_binding_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_cache_binding" ADD CONSTRAINT "project_cache_binding_cache_id_cache_id_fk" FOREIGN KEY ("cache_id") REFERENCES "public"."cache"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "cache_organization_id_idx" ON "cache" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "cache_org_name_idx" ON "cache" USING btree ("organization_id","name");--> statement-breakpoint
CREATE INDEX "project_auth_binding_project_id_idx" ON "project_auth_binding" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "project_auth_binding_database_id_idx" ON "project_auth_binding" USING btree ("database_id");--> statement-breakpoint
CREATE INDEX "project_cache_binding_project_id_idx" ON "project_cache_binding" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "project_cache_binding_cache_id_idx" ON "project_cache_binding" USING btree ("cache_id");--> statement-breakpoint
CREATE INDEX "project_cache_binding_project_binding_idx" ON "project_cache_binding" USING btree ("project_id","binding_name");
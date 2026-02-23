CREATE TYPE "public"."external_secret_injection_type" AS ENUM('header', 'query_param', 'body_param');--> statement-breakpoint
CREATE TYPE "public"."external_secret_match_type" AS ENUM('host', 'domain');--> statement-breakpoint
CREATE TABLE "external_secret" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"name" text NOT NULL,
	"organization_id" text NOT NULL,
	"encrypted_value" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "external_secret_rule" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"external_secret_id" text NOT NULL,
	"match_type" "external_secret_match_type" NOT NULL,
	"match_value" text NOT NULL,
	"injection_type" "external_secret_injection_type" NOT NULL,
	"injection_key" text NOT NULL,
	"injection_format" text
);
--> statement-breakpoint
CREATE TABLE "project_external_secret_binding" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"project_id" text NOT NULL,
	"external_secret_id" text NOT NULL,
	"binding_name" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "external_secret" ADD CONSTRAINT "external_secret_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "external_secret_rule" ADD CONSTRAINT "external_secret_rule_external_secret_id_external_secret_id_fk" FOREIGN KEY ("external_secret_id") REFERENCES "public"."external_secret"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_external_secret_binding" ADD CONSTRAINT "project_external_secret_binding_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_external_secret_binding" ADD CONSTRAINT "project_external_secret_binding_external_secret_id_external_secret_id_fk" FOREIGN KEY ("external_secret_id") REFERENCES "public"."external_secret"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "external_secret_organization_id_idx" ON "external_secret" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "external_secret_org_name_idx" ON "external_secret" USING btree ("organization_id","name");--> statement-breakpoint
CREATE INDEX "external_secret_rule_secret_id_idx" ON "external_secret_rule" USING btree ("external_secret_id");--> statement-breakpoint
CREATE INDEX "external_secret_rule_match_idx" ON "external_secret_rule" USING btree ("external_secret_id","match_type","match_value");--> statement-breakpoint
CREATE INDEX "project_external_secret_binding_project_id_idx" ON "project_external_secret_binding" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "project_external_secret_binding_secret_id_idx" ON "project_external_secret_binding" USING btree ("external_secret_id");--> statement-breakpoint
CREATE INDEX "project_external_secret_binding_project_binding_idx" ON "project_external_secret_binding" USING btree ("project_id","binding_name");
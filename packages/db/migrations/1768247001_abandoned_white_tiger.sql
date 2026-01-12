CREATE TYPE "public"."dns_management_mode" AS ENUM('ploy_managed', 'third_party');--> statement-breakpoint
CREATE TYPE "public"."dns_record_type" AS ENUM('a', 'aaaa', 'cname', 'txt', 'mx', 'ns', 'soa', 'srv', 'caa');--> statement-breakpoint
CREATE TYPE "public"."domain_verification_status" AS ENUM('pending', 'verified', 'failed');--> statement-breakpoint
CREATE TABLE "dns_record" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"organization_domain_id" text NOT NULL,
	"name" text NOT NULL,
	"type" "dns_record_type" NOT NULL,
	"content" text NOT NULL,
	"ttl" integer DEFAULT 3600 NOT NULL,
	"priority" integer,
	"flatten_cname" boolean DEFAULT false NOT NULL,
	"ploy_routing" boolean DEFAULT false NOT NULL,
	"project_id" text,
	"branch" text,
	"proxied" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "organization_domain" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"organization_id" text NOT NULL,
	"domain" text NOT NULL,
	"verification_status" "domain_verification_status" DEFAULT 'pending' NOT NULL,
	"verification_token" text NOT NULL,
	"verified_at" timestamp,
	"dns_management_mode" "dns_management_mode" DEFAULT 'third_party' NOT NULL,
	"ns_verified" boolean DEFAULT false NOT NULL,
	"ns_verified_at" timestamp,
	"assigned_ns1" text,
	"assigned_ns2" text,
	CONSTRAINT "organization_domain_domain_unique" UNIQUE("domain")
);
--> statement-breakpoint
ALTER TABLE "organization" ADD COLUMN "assigned_ns1" text;--> statement-breakpoint
ALTER TABLE "organization" ADD COLUMN "assigned_ns2" text;--> statement-breakpoint
ALTER TABLE "dns_record" ADD CONSTRAINT "dns_record_organization_domain_id_organization_domain_id_fk" FOREIGN KEY ("organization_domain_id") REFERENCES "public"."organization_domain"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dns_record" ADD CONSTRAINT "dns_record_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "organization_domain" ADD CONSTRAINT "organization_domain_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "dns_record_org_domain_id_idx" ON "dns_record" USING btree ("organization_domain_id");--> statement-breakpoint
CREATE INDEX "dns_record_name_type_idx" ON "dns_record" USING btree ("name","type");--> statement-breakpoint
CREATE INDEX "dns_record_ploy_routing_idx" ON "dns_record" USING btree ("ploy_routing");--> statement-breakpoint
CREATE INDEX "organization_domain_org_id_idx" ON "organization_domain" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "organization_domain_domain_idx" ON "organization_domain" USING btree ("domain");--> statement-breakpoint
CREATE INDEX "organization_domain_verification_status_idx" ON "organization_domain" USING btree ("verification_status");
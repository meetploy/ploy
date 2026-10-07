CREATE TABLE "custom_domain" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"project_id" text NOT NULL,
	"domain" text NOT NULL,
	"branch" text NOT NULL,
	"verified" boolean DEFAULT false NOT NULL,
	"verified_at" timestamp,
	CONSTRAINT "custom_domain_domain_unique" UNIQUE("domain")
);
--> statement-breakpoint
ALTER TABLE "custom_domain" ADD CONSTRAINT "custom_domain_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "custom_domain_project_id_idx" ON "custom_domain" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "custom_domain_domain_idx" ON "custom_domain" USING btree ("domain");
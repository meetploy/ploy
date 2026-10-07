CREATE TYPE "public"."sandbox_status" AS ENUM('provisioning', 'running', 'sleeping', 'stopped', 'destroyed');--> statement-breakpoint
CREATE TABLE "project_sandbox_binding" (
	"id" text COLLATE "C" PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"project_id" text COLLATE "C" NOT NULL,
	"binding_name" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sandbox" (
	"id" text COLLATE "C" PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL,
	"project_id" text COLLATE "C" NOT NULL,
	"external_id" text NOT NULL,
	"status" "sandbox_status" DEFAULT 'provisioning' NOT NULL,
	"container_id" text,
	"volume_name" text NOT NULL,
	"image" text NOT NULL,
	"sleep_after_s" integer DEFAULT 600 NOT NULL,
	"keep_alive" boolean DEFAULT false NOT NULL,
	"last_active_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "project_sandbox_binding" ADD CONSTRAINT "project_sandbox_binding_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sandbox" ADD CONSTRAINT "sandbox_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sandbox" ADD CONSTRAINT "sandbox_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "project_sandbox_binding_project_id_idx" ON "project_sandbox_binding" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "project_sandbox_binding_project_binding_idx" ON "project_sandbox_binding" USING btree ("project_id","binding_name");--> statement-breakpoint
CREATE INDEX "sandbox_organization_id_idx" ON "sandbox" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "sandbox_project_id_idx" ON "sandbox" USING btree ("project_id");--> statement-breakpoint
CREATE UNIQUE INDEX "sandbox_project_external_idx" ON "sandbox" USING btree ("project_id","external_id");
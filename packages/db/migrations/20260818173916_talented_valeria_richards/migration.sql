CREATE TABLE "deploy_button_attempt" (
	"id" text COLLATE "C" PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"expires_at" timestamp NOT NULL,
	"user_id" text COLLATE "C" NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL,
	"repository_id" text COLLATE "C",
	"project_id" text COLLATE "C",
	"deployment_id" text COLLATE "C",
	"source_owner" text NOT NULL,
	"source_repository" text NOT NULL,
	"source_ref" text NOT NULL,
	"ploy_config_path" text NOT NULL,
	"target_owner" text NOT NULL,
	"target_account_id" integer NOT NULL,
	"target_repository" text NOT NULL,
	"project_name" text NOT NULL,
	"visibility" "project_visibility" NOT NULL,
	"environment_keys" jsonb NOT NULL,
	"environment_description" text,
	"environment_link" text,
	"status" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "deploy_button_attempt" ADD CONSTRAINT "deploy_button_attempt_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deploy_button_attempt" ADD CONSTRAINT "deploy_button_attempt_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deploy_button_attempt" ADD CONSTRAINT "deploy_button_attempt_repository_id_repository_id_fk" FOREIGN KEY ("repository_id") REFERENCES "public"."repository"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deploy_button_attempt" ADD CONSTRAINT "deploy_button_attempt_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deploy_button_attempt" ADD CONSTRAINT "deploy_button_attempt_deployment_id_deployment_id_fk" FOREIGN KEY ("deployment_id") REFERENCES "public"."deployment"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "deploy_button_attempt_user_id_idx" ON "deploy_button_attempt" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "deploy_button_attempt_repository_id_idx" ON "deploy_button_attempt" USING btree ("repository_id");--> statement-breakpoint
CREATE INDEX "deploy_button_attempt_expires_at_idx" ON "deploy_button_attempt" USING btree ("expires_at");
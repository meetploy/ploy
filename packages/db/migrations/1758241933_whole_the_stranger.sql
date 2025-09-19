CREATE TABLE "github_webhook" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"github_id" text NOT NULL,
	"repository_id" text NOT NULL,
	"event_type" text NOT NULL,
	"action" text,
	"delivery_id" text NOT NULL,
	"signature" text NOT NULL,
	"payload" jsonb NOT NULL,
	"processed" boolean DEFAULT false NOT NULL,
	"processed_at" timestamp,
	"error_message" text,
	CONSTRAINT "github_webhook_deliveryId_unique" UNIQUE("delivery_id")
);
--> statement-breakpoint
CREATE TABLE "repository" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"github_id" integer NOT NULL,
	"name" text NOT NULL,
	"full_name" text NOT NULL,
	"description" text,
	"private" boolean DEFAULT false NOT NULL,
	"default_branch" text DEFAULT 'main' NOT NULL,
	"language" text,
	"stargazers_count" integer DEFAULT 0 NOT NULL,
	"forks_count" integer DEFAULT 0 NOT NULL,
	"open_issues_count" integer DEFAULT 0 NOT NULL,
	"url" text NOT NULL,
	"clone_url" text NOT NULL,
	"ssh_url" text NOT NULL,
	"pushed_at" timestamp,
	"user_id" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"sync_enabled" boolean DEFAULT true NOT NULL,
	"last_sync_at" timestamp,
	CONSTRAINT "repository_githubId_unique" UNIQUE("github_id")
);
--> statement-breakpoint
CREATE TABLE "repository_file" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"repository_id" text NOT NULL,
	"path" text NOT NULL,
	"name" text NOT NULL,
	"sha" text NOT NULL,
	"size" integer DEFAULT 0 NOT NULL,
	"content" text,
	"content_type" text DEFAULT 'text/markdown' NOT NULL,
	"last_modified" timestamp NOT NULL,
	"branch" text DEFAULT 'main' NOT NULL,
	CONSTRAINT "repository_file_repositoryId_path_branch_unique" UNIQUE("repository_id","path","branch")
);
--> statement-breakpoint
ALTER TABLE "github_webhook" ADD CONSTRAINT "github_webhook_repository_id_repository_id_fk" FOREIGN KEY ("repository_id") REFERENCES "public"."repository"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "repository" ADD CONSTRAINT "repository_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "repository_file" ADD CONSTRAINT "repository_file_repository_id_repository_id_fk" FOREIGN KEY ("repository_id") REFERENCES "public"."repository"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "github_webhook_repository_id_idx" ON "github_webhook" USING btree ("repository_id");--> statement-breakpoint
CREATE INDEX "github_webhook_event_type_idx" ON "github_webhook" USING btree ("event_type");--> statement-breakpoint
CREATE INDEX "github_webhook_delivery_id_idx" ON "github_webhook" USING btree ("delivery_id");--> statement-breakpoint
CREATE INDEX "github_webhook_processed_idx" ON "github_webhook" USING btree ("processed");--> statement-breakpoint
CREATE INDEX "repository_user_id_idx" ON "repository" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "repository_github_id_idx" ON "repository" USING btree ("github_id");--> statement-breakpoint
CREATE INDEX "repository_full_name_idx" ON "repository" USING btree ("full_name");--> statement-breakpoint
CREATE INDEX "repository_file_repository_id_idx" ON "repository_file" USING btree ("repository_id");--> statement-breakpoint
CREATE INDEX "repository_file_path_idx" ON "repository_file" USING btree ("path");
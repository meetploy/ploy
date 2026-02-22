CREATE TABLE "github_pr_comment" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"deployment_id" text NOT NULL,
	"repository_id" text NOT NULL,
	"pr_number" integer NOT NULL,
	"comment_id" bigint NOT NULL,
	"branch" text NOT NULL,
	"commit_sha" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "github_pr_comment" ADD CONSTRAINT "github_pr_comment_deployment_id_deployment_id_fk" FOREIGN KEY ("deployment_id") REFERENCES "public"."deployment"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "github_pr_comment" ADD CONSTRAINT "github_pr_comment_repository_id_repository_id_fk" FOREIGN KEY ("repository_id") REFERENCES "public"."repository"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "github_pr_comment_deployment_id_idx" ON "github_pr_comment" USING btree ("deployment_id");--> statement-breakpoint
CREATE INDEX "github_pr_comment_repository_id_idx" ON "github_pr_comment" USING btree ("repository_id");--> statement-breakpoint
CREATE INDEX "github_pr_comment_pr_number_idx" ON "github_pr_comment" USING btree ("pr_number");--> statement-breakpoint
CREATE INDEX "github_pr_comment_branch_idx" ON "github_pr_comment" USING btree ("branch");
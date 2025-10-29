ALTER TABLE "github_pr_comment" DROP CONSTRAINT "github_pr_comment_deployment_id_deployment_id_fk";
--> statement-breakpoint
DROP INDEX "github_pr_comment_deployment_id_idx";--> statement-breakpoint
ALTER TABLE "github_pr_comment" DROP COLUMN "deployment_id";--> statement-breakpoint
ALTER TABLE "github_pr_comment" ADD CONSTRAINT "github_pr_comment_repo_pr_branch_unique" UNIQUE("repository_id","pr_number","branch");
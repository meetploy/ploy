DROP INDEX "environment_variable_environment_idx";--> statement-breakpoint
ALTER TABLE "environment_variable" DROP COLUMN "environment";--> statement-breakpoint
DROP TYPE "public"."environment_variable_environment";
CREATE TYPE "public"."deployment_log_level" AS ENUM('info', 'error', 'warning');--> statement-breakpoint
CREATE TYPE "public"."deployment_status" AS ENUM('pending', 'syncing', 'building', 'uploading', 'success', 'failure', 'timeout');--> statement-breakpoint
CREATE TYPE "public"."live_log_level" AS ENUM('log', 'warn', 'error', 'info', 'debug');--> statement-breakpoint
CREATE TYPE "public"."organization_plan" AS ENUM('free', 'pro');--> statement-breakpoint
CREATE TYPE "public"."organization_status" AS ENUM('active', 'inactive', 'deleted');--> statement-breakpoint
CREATE TYPE "public"."project_kind" AS ENUM('static', 'dynamic');--> statement-breakpoint
CREATE TYPE "public"."project_status" AS ENUM('active', 'inactive', 'deleted');--> statement-breakpoint
CREATE TYPE "public"."project_visibility" AS ENUM('public', 'private');--> statement-breakpoint
CREATE TYPE "public"."repository_status" AS ENUM('active', 'archived', 'removed');--> statement-breakpoint
ALTER TABLE "deployment" ALTER COLUMN "status" SET DEFAULT 'pending'::"public"."deployment_status";--> statement-breakpoint
ALTER TABLE "deployment" ALTER COLUMN "status" SET DATA TYPE "public"."deployment_status" USING "status"::"public"."deployment_status";--> statement-breakpoint
ALTER TABLE "deployment_log" ALTER COLUMN "level" SET DEFAULT 'info'::"public"."deployment_log_level";--> statement-breakpoint
ALTER TABLE "deployment_log" ALTER COLUMN "level" SET DATA TYPE "public"."deployment_log_level" USING "level"::"public"."deployment_log_level";--> statement-breakpoint
ALTER TABLE "live_log" ALTER COLUMN "level" SET DEFAULT 'log'::"public"."live_log_level";--> statement-breakpoint
ALTER TABLE "live_log" ALTER COLUMN "level" SET DATA TYPE "public"."live_log_level" USING "level"::"public"."live_log_level";--> statement-breakpoint
ALTER TABLE "organization" ALTER COLUMN "status" SET DEFAULT 'active'::"public"."organization_status";--> statement-breakpoint
ALTER TABLE "organization" ALTER COLUMN "status" SET DATA TYPE "public"."organization_status" USING "status"::"public"."organization_status";--> statement-breakpoint
ALTER TABLE "organization" ALTER COLUMN "status" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "organization" ALTER COLUMN "plan" SET DEFAULT 'free'::"public"."organization_plan";--> statement-breakpoint
ALTER TABLE "organization" ALTER COLUMN "plan" SET DATA TYPE "public"."organization_plan" USING "plan"::"public"."organization_plan";--> statement-breakpoint
ALTER TABLE "project" ALTER COLUMN "visibility" SET DEFAULT 'public'::"public"."project_visibility";--> statement-breakpoint
ALTER TABLE "project" ALTER COLUMN "visibility" SET DATA TYPE "public"."project_visibility" USING "visibility"::"public"."project_visibility";--> statement-breakpoint
ALTER TABLE "project" ALTER COLUMN "status" SET DEFAULT 'active'::"public"."project_status";--> statement-breakpoint
ALTER TABLE "project" ALTER COLUMN "status" SET DATA TYPE "public"."project_status" USING "status"::"public"."project_status";--> statement-breakpoint
ALTER TABLE "project" ALTER COLUMN "status" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "project" ALTER COLUMN "kind" SET DEFAULT 'static'::"public"."project_kind";--> statement-breakpoint
ALTER TABLE "project" ALTER COLUMN "kind" SET DATA TYPE "public"."project_kind" USING "kind"::"public"."project_kind";--> statement-breakpoint
ALTER TABLE "repository" ALTER COLUMN "status" SET DEFAULT 'active'::"public"."repository_status";--> statement-breakpoint
ALTER TABLE "repository" ALTER COLUMN "status" SET DATA TYPE "public"."repository_status" USING "status"::"public"."repository_status";
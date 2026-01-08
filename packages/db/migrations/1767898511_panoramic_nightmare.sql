CREATE TYPE "public"."deployment_log_level" AS ENUM('info', 'error', 'warning');--> statement-breakpoint
CREATE TYPE "public"."deployment_status" AS ENUM('pending', 'syncing', 'building', 'uploading', 'success', 'failure', 'timeout');--> statement-breakpoint
CREATE TYPE "public"."environment_variable_kind" AS ENUM('secret', 'plaintext');--> statement-breakpoint
CREATE TYPE "public"."invitation_status" AS ENUM('pending', 'accepted', 'expired', 'revoked');--> statement-breakpoint
CREATE TYPE "public"."live_log_kind" AS ENUM('standard', 'ai');--> statement-breakpoint
CREATE TYPE "public"."live_log_level" AS ENUM('log', 'warn', 'error', 'info', 'debug');--> statement-breakpoint
CREATE TYPE "public"."organization_plan" AS ENUM('free', 'pro');--> statement-breakpoint
CREATE TYPE "public"."organization_role" AS ENUM('owner', 'admin', 'developer', 'viewer');--> statement-breakpoint
CREATE TYPE "public"."organization_status" AS ENUM('active', 'inactive', 'deleted');--> statement-breakpoint
CREATE TYPE "public"."project_kind" AS ENUM('static', 'dynamic');--> statement-breakpoint
CREATE TYPE "public"."project_status" AS ENUM('active', 'inactive', 'deleted');--> statement-breakpoint
CREATE TYPE "public"."project_visibility" AS ENUM('public', 'private');--> statement-breakpoint
CREATE TYPE "public"."queue_message_status" AS ENUM('pending', 'processing', 'acknowledged', 'failed', 'dead_letter');--> statement-breakpoint
CREATE TYPE "public"."repository_status" AS ENUM('active', 'archived', 'removed');--> statement-breakpoint
CREATE TYPE "public"."workflow_execution_status" AS ENUM('pending', 'running', 'completed', 'failed', 'cancelled');--> statement-breakpoint
CREATE TYPE "public"."workflow_step_execution_status" AS ENUM('pending', 'running', 'completed', 'failed');--> statement-breakpoint
CREATE TABLE "account" (
	"id" text PRIMARY KEY NOT NULL,
	"account_id" text NOT NULL,
	"provider_id" text NOT NULL,
	"user_id" text NOT NULL,
	"access_token" text,
	"refresh_token" text,
	"id_token" text,
	"access_token_expires_at" timestamp,
	"refresh_token_expires_at" timestamp,
	"scope" text,
	"password" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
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
CREATE TABLE "database" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"name" text NOT NULL,
	"organization_id" text NOT NULL,
	"region" text DEFAULT 'us-central1' NOT NULL
);
--> statement-breakpoint
CREATE TABLE "db_usage_log" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"organization_id" text NOT NULL,
	"database_id" text NOT NULL,
	"rows_read" integer DEFAULT 0 NOT NULL,
	"rows_written" integer DEFAULT 0 NOT NULL,
	"price" text,
	"processed_at" timestamp,
	"metadata" jsonb
);
--> statement-breakpoint
CREATE TABLE "deployment" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"project_id" text NOT NULL,
	"commit_sha" text NOT NULL,
	"commit_message" text,
	"branch" text DEFAULT 'main' NOT NULL,
	"sanitized_branch" text DEFAULT 'main' NOT NULL,
	"pr_number" integer,
	"status" "deployment_status" DEFAULT 'pending' NOT NULL,
	"error_message" text,
	"files_processed" integer DEFAULT 0 NOT NULL,
	"uploaded_files" integer DEFAULT 0 NOT NULL,
	"base_url" text,
	"url" text NOT NULL,
	"build_logs" text,
	"started_at" timestamp,
	"completed_at" timestamp,
	"github_deployment_id" bigint,
	"upload_dir_size" bigint
);
--> statement-breakpoint
CREATE TABLE "deployment_log" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"deployment_id" text NOT NULL,
	"level" "deployment_log_level" DEFAULT 'info' NOT NULL,
	"message" text NOT NULL,
	"command" text
);
--> statement-breakpoint
CREATE TABLE "environment_variable" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"project_id" text NOT NULL,
	"key" text NOT NULL,
	"value" text NOT NULL,
	"kind" "environment_variable_kind" DEFAULT 'plaintext' NOT NULL
);
--> statement-breakpoint
CREATE TABLE "github_installation" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"github_installation_id" integer NOT NULL,
	"user_id" text NOT NULL,
	"github_account_id" text NOT NULL,
	"github_account_login" text NOT NULL,
	"app_id" integer,
	"app_slug" text,
	"target_type" text,
	"permissions" jsonb,
	"events" jsonb,
	"suspended_at" timestamp,
	"deleted" boolean DEFAULT false NOT NULL,
	CONSTRAINT "github_installation_githubInstallationId_unique" UNIQUE("github_installation_id")
);
--> statement-breakpoint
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
CREATE TABLE "installation" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"uuid" text NOT NULL,
	"type" text NOT NULL,
	CONSTRAINT "installation_uuid_unique" UNIQUE("uuid")
);
--> statement-breakpoint
CREATE TABLE "internal_usage_log" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"organization_id" text NOT NULL,
	"project_id" text,
	"user_id" text NOT NULL,
	"kind" text NOT NULL,
	"model" text,
	"input_tokens" integer,
	"output_tokens" integer,
	"price" text,
	"processed_at" timestamp,
	"metadata" jsonb
);
--> statement-breakpoint
CREATE TABLE "invite_code" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"code" text NOT NULL,
	"description" text,
	CONSTRAINT "invite_code_code_unique" UNIQUE("code")
);
--> statement-breakpoint
CREATE TABLE "invite_code_usage" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"invite_code_id" text NOT NULL,
	"user_id" text NOT NULL,
	"used_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "live_log" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"deployment_id" text NOT NULL,
	"request_url" text NOT NULL,
	"level" "live_log_level" DEFAULT 'log' NOT NULL,
	"kind" "live_log_kind" DEFAULT 'standard' NOT NULL,
	"message" jsonb NOT NULL,
	"metadata" jsonb,
	"timestamp" timestamp DEFAULT now() NOT NULL,
	"processed_at" timestamp,
	"price" text
);
--> statement-breakpoint
CREATE TABLE "lock" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"key" text NOT NULL,
	CONSTRAINT "lock_key_unique" UNIQUE("key")
);
--> statement-breakpoint
CREATE TABLE "organization" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"name" text NOT NULL,
	"status" "organization_status" DEFAULT 'active' NOT NULL,
	"plan" "organization_plan" DEFAULT 'free' NOT NULL,
	"credits" text DEFAULT '0' NOT NULL
);
--> statement-breakpoint
CREATE TABLE "organization_invitation" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"organization_id" text NOT NULL,
	"email" text NOT NULL,
	"role" "organization_role" DEFAULT 'developer' NOT NULL,
	"token" text NOT NULL,
	"invited_by_id" text NOT NULL,
	"status" "invitation_status" DEFAULT 'pending' NOT NULL,
	"expires_at" timestamp NOT NULL,
	"accepted_at" timestamp,
	"accepted_by_user_id" text,
	CONSTRAINT "organization_invitation_token_unique" UNIQUE("token")
);
--> statement-breakpoint
CREATE TABLE "passkey" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"name" text,
	"public_key" text NOT NULL,
	"user_id" text NOT NULL,
	"credential_id" text NOT NULL,
	"counter" integer NOT NULL,
	"device_type" text,
	"backed_up" boolean,
	"transports" text
);
--> statement-breakpoint
CREATE TABLE "project" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"name" text NOT NULL,
	"organization_id" text NOT NULL,
	"repository_id" text,
	"description" text,
	"visibility" "project_visibility" DEFAULT 'public' NOT NULL,
	"status" "project_status" DEFAULT 'active' NOT NULL,
	"kind" "project_kind" DEFAULT 'static' NOT NULL,
	"deployment_url" text NOT NULL,
	"latest_deployment_id" text,
	"base" text,
	"monorepo" boolean DEFAULT false NOT NULL,
	"base_directory" text,
	"install_base" text,
	"output_directory" text,
	"build_command" text,
	"build_command_in_install_base" boolean DEFAULT false NOT NULL,
	"uses_d_1" boolean DEFAULT false NOT NULL,
	"uses_queue" boolean DEFAULT false NOT NULL,
	CONSTRAINT "project_deploymentUrl_unique" UNIQUE("deployment_url")
);
--> statement-breakpoint
CREATE TABLE "project_database_binding" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"project_id" text NOT NULL,
	"database_id" text NOT NULL,
	"binding_name" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "queue_message" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"project_id" text NOT NULL,
	"queue_name" text NOT NULL,
	"payload" jsonb NOT NULL,
	"status" "queue_message_status" DEFAULT 'pending' NOT NULL,
	"visible_at" timestamp DEFAULT now() NOT NULL,
	"attempt" integer DEFAULT 0 NOT NULL,
	"max_attempts" integer DEFAULT 3 NOT NULL,
	"last_error" text,
	"acknowledged_at" timestamp,
	"dead_lettered_at" timestamp
);
--> statement-breakpoint
CREATE TABLE "queue_message_delivery" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"message_id" text NOT NULL,
	"deployment_id" text,
	"attempt" integer NOT NULL,
	"success" boolean,
	"duration_ms" integer,
	"error_message" text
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
	"github_installation_id" text,
	"status" "repository_status" DEFAULT 'active' NOT NULL,
	"sync_enabled" boolean DEFAULT true NOT NULL,
	"last_sync_at" timestamp,
	CONSTRAINT "repository_githubId_unique" UNIQUE("github_id")
);
--> statement-breakpoint
CREATE TABLE "request_log" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"deployment_id" text NOT NULL,
	"method" text NOT NULL,
	"path" text NOT NULL,
	"url" text NOT NULL,
	"headers" jsonb NOT NULL,
	"status_code" integer,
	"client_ip" text,
	"wall_time" real,
	"cpu_time" real,
	"outcome" text,
	"timestamp" timestamp DEFAULT now() NOT NULL,
	"processed_at" timestamp
);
--> statement-breakpoint
CREATE TABLE "session" (
	"id" text PRIMARY KEY NOT NULL,
	"expires_at" timestamp DEFAULT now() NOT NULL,
	"token" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"ip_address" text,
	"user_agent" text,
	"user_id" text NOT NULL,
	CONSTRAINT "session_token_unique" UNIQUE("token")
);
--> statement-breakpoint
CREATE TABLE "user" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"name" text,
	"email" text NOT NULL,
	"email_verified" boolean DEFAULT false NOT NULL,
	"image" text,
	"onboarding_completed" boolean DEFAULT false NOT NULL,
	CONSTRAINT "user_email_unique" UNIQUE("email")
);
--> statement-breakpoint
CREATE TABLE "user_organization" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"user_id" text NOT NULL,
	"organization_id" text NOT NULL,
	"role" "organization_role" DEFAULT 'owner' NOT NULL
);
--> statement-breakpoint
CREATE TABLE "verification" (
	"id" text PRIMARY KEY NOT NULL,
	"identifier" text NOT NULL,
	"value" text NOT NULL,
	"expires_at" timestamp DEFAULT now() NOT NULL,
	"created_at" timestamp,
	"updated_at" timestamp
);
--> statement-breakpoint
CREATE TABLE "workflow_execution" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"project_id" text NOT NULL,
	"workflow_name" text NOT NULL,
	"status" "workflow_execution_status" DEFAULT 'pending' NOT NULL,
	"step_order" jsonb NOT NULL,
	"current_step_index" integer DEFAULT 0 NOT NULL,
	"input" jsonb,
	"output" jsonb,
	"error_message" text,
	"started_at" timestamp,
	"completed_at" timestamp
);
--> statement-breakpoint
CREATE TABLE "workflow_step_execution" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"workflow_execution_id" text NOT NULL,
	"step_name" text NOT NULL,
	"step_index" integer NOT NULL,
	"status" "workflow_step_execution_status" DEFAULT 'pending' NOT NULL,
	"input" jsonb,
	"output" jsonb,
	"error_message" text,
	"duration_ms" integer,
	"started_at" timestamp,
	"completed_at" timestamp,
	"idempotency_key" text NOT NULL,
	CONSTRAINT "workflow_step_execution_idempotencyKey_unique" UNIQUE("idempotency_key")
);
--> statement-breakpoint
ALTER TABLE "account" ADD CONSTRAINT "account_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "custom_domain" ADD CONSTRAINT "custom_domain_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "database" ADD CONSTRAINT "database_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "db_usage_log" ADD CONSTRAINT "db_usage_log_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "db_usage_log" ADD CONSTRAINT "db_usage_log_database_id_database_id_fk" FOREIGN KEY ("database_id") REFERENCES "public"."database"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deployment" ADD CONSTRAINT "deployment_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deployment_log" ADD CONSTRAINT "deployment_log_deployment_id_deployment_id_fk" FOREIGN KEY ("deployment_id") REFERENCES "public"."deployment"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "environment_variable" ADD CONSTRAINT "environment_variable_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "github_installation" ADD CONSTRAINT "github_installation_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "github_pr_comment" ADD CONSTRAINT "github_pr_comment_deployment_id_deployment_id_fk" FOREIGN KEY ("deployment_id") REFERENCES "public"."deployment"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "github_pr_comment" ADD CONSTRAINT "github_pr_comment_repository_id_repository_id_fk" FOREIGN KEY ("repository_id") REFERENCES "public"."repository"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "github_webhook" ADD CONSTRAINT "github_webhook_repository_id_repository_id_fk" FOREIGN KEY ("repository_id") REFERENCES "public"."repository"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "internal_usage_log" ADD CONSTRAINT "internal_usage_log_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "internal_usage_log" ADD CONSTRAINT "internal_usage_log_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "internal_usage_log" ADD CONSTRAINT "internal_usage_log_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invite_code_usage" ADD CONSTRAINT "invite_code_usage_invite_code_id_invite_code_id_fk" FOREIGN KEY ("invite_code_id") REFERENCES "public"."invite_code"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invite_code_usage" ADD CONSTRAINT "invite_code_usage_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "live_log" ADD CONSTRAINT "live_log_deployment_id_deployment_id_fk" FOREIGN KEY ("deployment_id") REFERENCES "public"."deployment"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "organization_invitation" ADD CONSTRAINT "organization_invitation_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "organization_invitation" ADD CONSTRAINT "organization_invitation_invited_by_id_user_id_fk" FOREIGN KEY ("invited_by_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "organization_invitation" ADD CONSTRAINT "organization_invitation_accepted_by_user_id_user_id_fk" FOREIGN KEY ("accepted_by_user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "passkey" ADD CONSTRAINT "passkey_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project" ADD CONSTRAINT "project_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project" ADD CONSTRAINT "project_repository_id_repository_id_fk" FOREIGN KEY ("repository_id") REFERENCES "public"."repository"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_database_binding" ADD CONSTRAINT "project_database_binding_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_database_binding" ADD CONSTRAINT "project_database_binding_database_id_database_id_fk" FOREIGN KEY ("database_id") REFERENCES "public"."database"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "queue_message" ADD CONSTRAINT "queue_message_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "queue_message_delivery" ADD CONSTRAINT "queue_message_delivery_message_id_queue_message_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."queue_message"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "queue_message_delivery" ADD CONSTRAINT "queue_message_delivery_deployment_id_deployment_id_fk" FOREIGN KEY ("deployment_id") REFERENCES "public"."deployment"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "repository" ADD CONSTRAINT "repository_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "repository" ADD CONSTRAINT "repository_github_installation_id_github_installation_id_fk" FOREIGN KEY ("github_installation_id") REFERENCES "public"."github_installation"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "request_log" ADD CONSTRAINT "request_log_deployment_id_deployment_id_fk" FOREIGN KEY ("deployment_id") REFERENCES "public"."deployment"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "session" ADD CONSTRAINT "session_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_organization" ADD CONSTRAINT "user_organization_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_organization" ADD CONSTRAINT "user_organization_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_execution" ADD CONSTRAINT "workflow_execution_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_step_execution" ADD CONSTRAINT "workflow_step_execution_workflow_execution_id_workflow_execution_id_fk" FOREIGN KEY ("workflow_execution_id") REFERENCES "public"."workflow_execution"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "account_user_id_idx" ON "account" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "custom_domain_project_id_idx" ON "custom_domain" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "custom_domain_domain_idx" ON "custom_domain" USING btree ("domain");--> statement-breakpoint
CREATE INDEX "database_organization_id_idx" ON "database" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "database_org_name_idx" ON "database" USING btree ("organization_id","name");--> statement-breakpoint
CREATE INDEX "db_usage_log_organization_id_idx" ON "db_usage_log" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "db_usage_log_database_id_idx" ON "db_usage_log" USING btree ("database_id");--> statement-breakpoint
CREATE INDEX "db_usage_log_processed_at_idx" ON "db_usage_log" USING btree ("processed_at");--> statement-breakpoint
CREATE INDEX "db_usage_log_created_at_idx" ON "db_usage_log" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "deployment_project_id_idx" ON "deployment" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "deployment_commit_sha_idx" ON "deployment" USING btree ("commit_sha");--> statement-breakpoint
CREATE INDEX "deployment_branch_idx" ON "deployment" USING btree ("branch");--> statement-breakpoint
CREATE INDEX "deployment_sanitized_branch_idx" ON "deployment" USING btree ("sanitized_branch");--> statement-breakpoint
CREATE INDEX "deployment_pr_number_idx" ON "deployment" USING btree ("pr_number");--> statement-breakpoint
CREATE INDEX "deployment_status_idx" ON "deployment" USING btree ("status");--> statement-breakpoint
CREATE INDEX "deployment_created_at_idx" ON "deployment" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "deployment_url_idx" ON "deployment" USING btree ("url");--> statement-breakpoint
CREATE INDEX "deployment_log_deployment_id_idx" ON "deployment_log" USING btree ("deployment_id");--> statement-breakpoint
CREATE INDEX "deployment_log_created_at_idx" ON "deployment_log" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "environment_variable_project_id_idx" ON "environment_variable" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "github_installation_user_id_idx" ON "github_installation" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "github_installation_github_id_idx" ON "github_installation" USING btree ("github_installation_id");--> statement-breakpoint
CREATE INDEX "github_pr_comment_deployment_id_idx" ON "github_pr_comment" USING btree ("deployment_id");--> statement-breakpoint
CREATE INDEX "github_pr_comment_repository_id_idx" ON "github_pr_comment" USING btree ("repository_id");--> statement-breakpoint
CREATE INDEX "github_pr_comment_pr_number_idx" ON "github_pr_comment" USING btree ("pr_number");--> statement-breakpoint
CREATE INDEX "github_pr_comment_branch_idx" ON "github_pr_comment" USING btree ("branch");--> statement-breakpoint
CREATE INDEX "github_webhook_repository_id_idx" ON "github_webhook" USING btree ("repository_id");--> statement-breakpoint
CREATE INDEX "github_webhook_event_type_idx" ON "github_webhook" USING btree ("event_type");--> statement-breakpoint
CREATE INDEX "github_webhook_delivery_id_idx" ON "github_webhook" USING btree ("delivery_id");--> statement-breakpoint
CREATE INDEX "github_webhook_processed_idx" ON "github_webhook" USING btree ("processed");--> statement-breakpoint
CREATE INDEX "internal_usage_log_organization_id_idx" ON "internal_usage_log" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "internal_usage_log_processed_at_idx" ON "internal_usage_log" USING btree ("processed_at");--> statement-breakpoint
CREATE INDEX "internal_usage_log_kind_idx" ON "internal_usage_log" USING btree ("kind");--> statement-breakpoint
CREATE INDEX "invite_code_code_idx" ON "invite_code" USING btree ("code");--> statement-breakpoint
CREATE INDEX "invite_code_usage_invite_code_id_idx" ON "invite_code_usage" USING btree ("invite_code_id");--> statement-breakpoint
CREATE INDEX "invite_code_usage_user_id_idx" ON "invite_code_usage" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "live_log_deployment_id_idx" ON "live_log" USING btree ("deployment_id");--> statement-breakpoint
CREATE INDEX "live_log_created_at_idx" ON "live_log" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "live_log_timestamp_idx" ON "live_log" USING btree ("timestamp");--> statement-breakpoint
CREATE INDEX "live_log_processed_at_idx" ON "live_log" USING btree ("processed_at");--> statement-breakpoint
CREATE INDEX "live_log_kind_idx" ON "live_log" USING btree ("kind");--> statement-breakpoint
CREATE INDEX "organization_invitation_org_id_idx" ON "organization_invitation" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "organization_invitation_email_idx" ON "organization_invitation" USING btree ("email");--> statement-breakpoint
CREATE INDEX "organization_invitation_token_idx" ON "organization_invitation" USING btree ("token");--> statement-breakpoint
CREATE INDEX "organization_invitation_status_idx" ON "organization_invitation" USING btree ("status");--> statement-breakpoint
CREATE INDEX "passkey_user_id_idx" ON "passkey" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "project_organization_id_idx" ON "project" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "project_repository_id_idx" ON "project" USING btree ("repository_id");--> statement-breakpoint
CREATE INDEX "project_deployment_url_idx" ON "project" USING btree ("deployment_url");--> statement-breakpoint
CREATE INDEX "project_latest_deployment_id_idx" ON "project" USING btree ("latest_deployment_id");--> statement-breakpoint
CREATE INDEX "project_database_binding_project_id_idx" ON "project_database_binding" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "project_database_binding_database_id_idx" ON "project_database_binding" USING btree ("database_id");--> statement-breakpoint
CREATE INDEX "project_database_binding_project_binding_idx" ON "project_database_binding" USING btree ("project_id","binding_name");--> statement-breakpoint
CREATE INDEX "queue_message_project_id_idx" ON "queue_message" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "queue_message_project_queue_idx" ON "queue_message" USING btree ("project_id","queue_name");--> statement-breakpoint
CREATE INDEX "queue_message_status_visible_idx" ON "queue_message" USING btree ("status","visible_at");--> statement-breakpoint
CREATE INDEX "queue_message_created_at_idx" ON "queue_message" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "queue_message_delivery_message_idx" ON "queue_message_delivery" USING btree ("message_id");--> statement-breakpoint
CREATE INDEX "queue_message_delivery_created_at_idx" ON "queue_message_delivery" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "repository_user_id_idx" ON "repository" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "repository_github_id_idx" ON "repository" USING btree ("github_id");--> statement-breakpoint
CREATE INDEX "repository_full_name_idx" ON "repository" USING btree ("full_name");--> statement-breakpoint
CREATE INDEX "repository_github_installation_id_idx" ON "repository" USING btree ("github_installation_id");--> statement-breakpoint
CREATE INDEX "request_log_deployment_id_idx" ON "request_log" USING btree ("deployment_id");--> statement-breakpoint
CREATE INDEX "request_log_created_at_idx" ON "request_log" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "request_log_timestamp_idx" ON "request_log" USING btree ("timestamp");--> statement-breakpoint
CREATE INDEX "request_log_method_idx" ON "request_log" USING btree ("method");--> statement-breakpoint
CREATE INDEX "request_log_processed_at_idx" ON "request_log" USING btree ("processed_at");--> statement-breakpoint
CREATE INDEX "session_user_id_idx" ON "session" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "user_organization_user_id_idx" ON "user_organization" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "user_organization_organization_id_idx" ON "user_organization" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "workflow_execution_project_idx" ON "workflow_execution" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "workflow_execution_status_idx" ON "workflow_execution" USING btree ("status");--> statement-breakpoint
CREATE INDEX "workflow_execution_created_at_idx" ON "workflow_execution" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "workflow_step_execution_exec_idx" ON "workflow_step_execution" USING btree ("workflow_execution_id");--> statement-breakpoint
CREATE INDEX "workflow_step_execution_status_idx" ON "workflow_step_execution" USING btree ("status");
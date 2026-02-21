CREATE TYPE "public"."backup_status" AS ENUM('active', 'inactive', 'starting', 'stopping', 'error');--> statement-breakpoint
CREATE TYPE "public"."build_log_level" AS ENUM('info', 'error', 'warning');--> statement-breakpoint
CREATE TYPE "public"."deployment_status" AS ENUM('pending', 'syncing', 'building', 'uploading', 'success', 'failure', 'timeout');--> statement-breakpoint
CREATE TYPE "public"."dns_management_mode" AS ENUM('ploy_managed', 'third_party');--> statement-breakpoint
CREATE TYPE "public"."dns_record_type" AS ENUM('a', 'aaaa', 'cname', 'txt', 'mx', 'ns', 'soa', 'srv', 'caa');--> statement-breakpoint
CREATE TYPE "public"."domain_verification_status" AS ENUM('pending', 'verified', 'failed');--> statement-breakpoint
CREATE TYPE "public"."environment_variable_kind" AS ENUM('secret', 'plaintext');--> statement-breakpoint
CREATE TYPE "public"."external_secret_injection_type" AS ENUM('header', 'query_param', 'body_param');--> statement-breakpoint
CREATE TYPE "public"."external_secret_match_type" AS ENUM('host', 'domain');--> statement-breakpoint
CREATE TYPE "public"."invitation_status" AS ENUM('pending', 'accepted', 'expired', 'revoked');--> statement-breakpoint
CREATE TYPE "public"."live_log_kind" AS ENUM('standard', 'ai');--> statement-breakpoint
CREATE TYPE "public"."live_log_level" AS ENUM('log', 'warn', 'error', 'info', 'debug');--> statement-breakpoint
CREATE TYPE "public"."message_status" AS ENUM('pending', 'processing', 'acknowledged', 'failed', 'dead_letter');--> statement-breakpoint
CREATE TYPE "public"."organization_plan" AS ENUM('free', 'pro');--> statement-breakpoint
CREATE TYPE "public"."organization_role" AS ENUM('owner', 'admin', 'developer', 'viewer');--> statement-breakpoint
CREATE TYPE "public"."organization_status" AS ENUM('active', 'inactive', 'deleted');--> statement-breakpoint
CREATE TYPE "public"."project_kind" AS ENUM('static', 'dynamic');--> statement-breakpoint
CREATE TYPE "public"."project_status" AS ENUM('active', 'inactive', 'deleted');--> statement-breakpoint
CREATE TYPE "public"."project_visibility" AS ENUM('public', 'private');--> statement-breakpoint
CREATE TYPE "public"."repository_status" AS ENUM('active', 'archived', 'removed');--> statement-breakpoint
CREATE TYPE "public"."restore_status" AS ENUM('pending', 'in_progress', 'completed', 'failed');--> statement-breakpoint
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
CREATE TABLE "build_log" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"deployment_id" text NOT NULL,
	"level" "build_log_level" DEFAULT 'info' NOT NULL,
	"message" jsonb NOT NULL,
	"command" text
);
--> statement-breakpoint
CREATE TABLE "cache" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"name" text NOT NULL,
	"organization_id" text NOT NULL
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
CREATE TABLE "database_backup_snapshot" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"database_id" text NOT NULL,
	"generation" text NOT NULL,
	"wal_index" integer NOT NULL,
	"size_bytes" bigint,
	"snapshot_path" text
);
--> statement-breakpoint
CREATE TABLE "database_restore" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"database_id" text NOT NULL,
	"snapshot_id" text,
	"status" "restore_status" DEFAULT 'pending' NOT NULL,
	"target_timestamp" timestamp,
	"requested_by_user_id" text NOT NULL,
	"completed_at" timestamp,
	"error_message" text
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
	"insights_processed_at" timestamp,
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
CREATE TABLE "external_secret" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"name" text NOT NULL,
	"organization_id" text NOT NULL,
	"encrypted_value" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "external_secret_rule" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"external_secret_id" text NOT NULL,
	"priority" integer DEFAULT 0 NOT NULL,
	"match_type" "external_secret_match_type" NOT NULL,
	"match_value" text NOT NULL,
	"injection_type" "external_secret_injection_type" NOT NULL,
	"injection_key" text NOT NULL,
	"injection_format" text
);
--> statement-breakpoint
CREATE TABLE "file_storage" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"name" text NOT NULL,
	"organization_id" text NOT NULL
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
CREATE TABLE "oauth_authorization_code" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"code" text NOT NULL,
	"user_id" text NOT NULL,
	"client_id" text NOT NULL,
	"redirect_uri" text NOT NULL,
	"expires_at" timestamp NOT NULL,
	"used" boolean DEFAULT false NOT NULL,
	"state" text,
	CONSTRAINT "oauth_authorization_code_code_unique" UNIQUE("code")
);
--> statement-breakpoint
CREATE TABLE "organization" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"name" text NOT NULL,
	"status" "organization_status" DEFAULT 'active' NOT NULL,
	"plan" "organization_plan" DEFAULT 'free' NOT NULL,
	"credits" text DEFAULT '0' NOT NULL,
	"assigned_nameservers" text[]
);
--> statement-breakpoint
CREATE TABLE "organization_backup" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"organization_id" text NOT NULL,
	"status" "backup_status" DEFAULT 'inactive' NOT NULL,
	"process_id" integer,
	"last_heartbeat" timestamp,
	"config_version" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"last_error_at" timestamp,
	CONSTRAINT "organization_backup_organizationId_unique" UNIQUE("organization_id")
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
	"assigned_nameservers" text[],
	CONSTRAINT "organization_domain_domain_unique" UNIQUE("domain")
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
	"ai" boolean DEFAULT false NOT NULL,
	CONSTRAINT "project_deploymentUrl_unique" UNIQUE("deployment_url")
);
--> statement-breakpoint
CREATE TABLE "project_analytics_hourly" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"period_start" timestamp NOT NULL,
	"project_id" text NOT NULL,
	"deployment_id" text NOT NULL,
	"total_requests" integer DEFAULT 0 NOT NULL,
	"unique_visitors" integer DEFAULT 0 NOT NULL,
	"pageviews" integer DEFAULT 0 NOT NULL,
	"errors" integer DEFAULT 0 NOT NULL,
	"request_errors" integer DEFAULT 0 NOT NULL,
	"live_log_errors" integer DEFAULT 0 NOT NULL,
	"total_request_size" bigint DEFAULT 0 NOT NULL,
	"total_response_size" bigint DEFAULT 0 NOT NULL,
	"avg_wall_time" real,
	"max_wall_time" real,
	"content_type_breakdown" jsonb,
	"origin_breakdown" jsonb,
	"path_breakdown" jsonb,
	"status_code_breakdown" jsonb,
	"processed_at" timestamp
);
--> statement-breakpoint
CREATE TABLE "project_auth_binding" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"project_id" text NOT NULL,
	"database_id" text NOT NULL,
	"binding_name" text NOT NULL,
	"jwt_secret" text NOT NULL,
	"access_token_expiry" integer DEFAULT 3600 NOT NULL,
	"refresh_token_expiry" integer DEFAULT 2592000 NOT NULL,
	"allow_signups" boolean DEFAULT true NOT NULL,
	"require_email_verification" boolean DEFAULT false NOT NULL,
	"require_name" boolean DEFAULT false NOT NULL,
	CONSTRAINT "project_auth_binding_project_unique" UNIQUE("project_id")
);
--> statement-breakpoint
CREATE TABLE "project_cache_binding" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"project_id" text NOT NULL,
	"cache_id" text NOT NULL,
	"binding_name" text NOT NULL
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
CREATE TABLE "project_external_secret_binding" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"project_id" text NOT NULL,
	"external_secret_id" text NOT NULL,
	"binding_name" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "project_file_storage_binding" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"project_id" text NOT NULL,
	"file_storage_id" text NOT NULL,
	"binding_name" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "project_queue_binding" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"project_id" text NOT NULL,
	"queue_id" text NOT NULL,
	"binding_name" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "project_state_binding" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"project_id" text NOT NULL,
	"state_id" text NOT NULL,
	"binding_name" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "project_workflow_binding" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"project_id" text NOT NULL,
	"workflow_id" text NOT NULL,
	"binding_name" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "query_insights_aggregate" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"database_id" text NOT NULL,
	"query_hash" text NOT NULL,
	"query_text" text NOT NULL,
	"query_type" text NOT NULL,
	"period_start" timestamp NOT NULL,
	"period_type" text NOT NULL,
	"total_calls" integer DEFAULT 0 NOT NULL,
	"total_duration_ms" real DEFAULT 0 NOT NULL,
	"avg_duration_ms" real DEFAULT 0 NOT NULL,
	"max_duration_ms" real DEFAULT 0 NOT NULL,
	"total_rows_read" integer DEFAULT 0 NOT NULL,
	"total_rows_written" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "query_plan_sample" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"database_id" text NOT NULL,
	"query_hash" text NOT NULL,
	"query_text" text NOT NULL,
	"query_type" text NOT NULL,
	"query_plan" text NOT NULL,
	"duration_ms" real NOT NULL,
	"rows_read" integer DEFAULT 0 NOT NULL,
	"rows_written" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "queue" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"name" text NOT NULL,
	"organization_id" text NOT NULL,
	"max_attempts" integer DEFAULT 3 NOT NULL,
	"visibility_timeout_seconds" integer DEFAULT 30 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "queue_message" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"queue_id" text NOT NULL,
	"source_project_id" text,
	"deployment_host" text,
	"payload" jsonb NOT NULL,
	"status" "message_status" DEFAULT 'pending' NOT NULL,
	"visible_at" timestamp DEFAULT now() NOT NULL,
	"attempt" integer DEFAULT 0 NOT NULL,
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
CREATE TABLE "queue_usage_log" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"organization_id" text NOT NULL,
	"queue_id" text NOT NULL,
	"message_count" integer DEFAULT 0 NOT NULL,
	"price" text,
	"processed_at" timestamp,
	"metadata" jsonb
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
	"processed_at" timestamp,
	"response_content_type" text,
	"origin" text,
	"request_size" integer,
	"response_size" integer,
	"visitor_hash" text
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
CREATE TABLE "state" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"name" text NOT NULL,
	"organization_id" text NOT NULL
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
CREATE TABLE "whitelist" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"email" text NOT NULL,
	CONSTRAINT "whitelist_email_unique" UNIQUE("email")
);
--> statement-breakpoint
CREATE TABLE "workflow" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"name" text NOT NULL,
	"organization_id" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "workflow_execution" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"workflow_id" text NOT NULL,
	"source_project_id" text,
	"workflow_name" text NOT NULL,
	"deployment_host" text,
	"status" "workflow_execution_status" DEFAULT 'pending' NOT NULL,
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
	"workflow_execution_id" text NOT NULL,
	"step_name" text NOT NULL,
	"step_index" integer NOT NULL,
	"status" "workflow_step_execution_status" DEFAULT 'pending' NOT NULL,
	"output" jsonb,
	"error_message" text,
	"duration_ms" integer,
	"idempotency_key" text NOT NULL,
	CONSTRAINT "workflow_step_execution_idempotencyKey_unique" UNIQUE("idempotency_key")
);
--> statement-breakpoint
CREATE TABLE "workflow_usage_log" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"organization_id" text NOT NULL,
	"workflow_id" text NOT NULL,
	"execution_count" integer DEFAULT 0 NOT NULL,
	"step_count" integer DEFAULT 0 NOT NULL,
	"price" text,
	"processed_at" timestamp,
	"metadata" jsonb
);
--> statement-breakpoint
ALTER TABLE "account" ADD CONSTRAINT "account_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "build_log" ADD CONSTRAINT "build_log_deployment_id_deployment_id_fk" FOREIGN KEY ("deployment_id") REFERENCES "public"."deployment"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cache" ADD CONSTRAINT "cache_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "custom_domain" ADD CONSTRAINT "custom_domain_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "database" ADD CONSTRAINT "database_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "database_backup_snapshot" ADD CONSTRAINT "database_backup_snapshot_database_id_database_id_fk" FOREIGN KEY ("database_id") REFERENCES "public"."database"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "database_restore" ADD CONSTRAINT "database_restore_database_id_database_id_fk" FOREIGN KEY ("database_id") REFERENCES "public"."database"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "database_restore" ADD CONSTRAINT "database_restore_snapshot_id_database_backup_snapshot_id_fk" FOREIGN KEY ("snapshot_id") REFERENCES "public"."database_backup_snapshot"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "database_restore" ADD CONSTRAINT "database_restore_requested_by_user_id_user_id_fk" FOREIGN KEY ("requested_by_user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "db_usage_log" ADD CONSTRAINT "db_usage_log_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "db_usage_log" ADD CONSTRAINT "db_usage_log_database_id_database_id_fk" FOREIGN KEY ("database_id") REFERENCES "public"."database"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deployment" ADD CONSTRAINT "deployment_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dns_record" ADD CONSTRAINT "dns_record_organization_domain_id_organization_domain_id_fk" FOREIGN KEY ("organization_domain_id") REFERENCES "public"."organization_domain"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dns_record" ADD CONSTRAINT "dns_record_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "environment_variable" ADD CONSTRAINT "environment_variable_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "external_secret" ADD CONSTRAINT "external_secret_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "external_secret_rule" ADD CONSTRAINT "external_secret_rule_external_secret_id_external_secret_id_fk" FOREIGN KEY ("external_secret_id") REFERENCES "public"."external_secret"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "file_storage" ADD CONSTRAINT "file_storage_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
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
ALTER TABLE "oauth_authorization_code" ADD CONSTRAINT "oauth_authorization_code_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "organization_backup" ADD CONSTRAINT "organization_backup_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "organization_domain" ADD CONSTRAINT "organization_domain_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "organization_invitation" ADD CONSTRAINT "organization_invitation_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "organization_invitation" ADD CONSTRAINT "organization_invitation_invited_by_id_user_id_fk" FOREIGN KEY ("invited_by_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "organization_invitation" ADD CONSTRAINT "organization_invitation_accepted_by_user_id_user_id_fk" FOREIGN KEY ("accepted_by_user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "passkey" ADD CONSTRAINT "passkey_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project" ADD CONSTRAINT "project_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project" ADD CONSTRAINT "project_repository_id_repository_id_fk" FOREIGN KEY ("repository_id") REFERENCES "public"."repository"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_analytics_hourly" ADD CONSTRAINT "project_analytics_hourly_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_analytics_hourly" ADD CONSTRAINT "project_analytics_hourly_deployment_id_deployment_id_fk" FOREIGN KEY ("deployment_id") REFERENCES "public"."deployment"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_auth_binding" ADD CONSTRAINT "project_auth_binding_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_auth_binding" ADD CONSTRAINT "project_auth_binding_database_id_database_id_fk" FOREIGN KEY ("database_id") REFERENCES "public"."database"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_cache_binding" ADD CONSTRAINT "project_cache_binding_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_cache_binding" ADD CONSTRAINT "project_cache_binding_cache_id_cache_id_fk" FOREIGN KEY ("cache_id") REFERENCES "public"."cache"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_database_binding" ADD CONSTRAINT "project_database_binding_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_database_binding" ADD CONSTRAINT "project_database_binding_database_id_database_id_fk" FOREIGN KEY ("database_id") REFERENCES "public"."database"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_external_secret_binding" ADD CONSTRAINT "project_external_secret_binding_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_external_secret_binding" ADD CONSTRAINT "project_external_secret_binding_external_secret_id_external_secret_id_fk" FOREIGN KEY ("external_secret_id") REFERENCES "public"."external_secret"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_file_storage_binding" ADD CONSTRAINT "project_file_storage_binding_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_file_storage_binding" ADD CONSTRAINT "project_file_storage_binding_file_storage_id_file_storage_id_fk" FOREIGN KEY ("file_storage_id") REFERENCES "public"."file_storage"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_queue_binding" ADD CONSTRAINT "project_queue_binding_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_queue_binding" ADD CONSTRAINT "project_queue_binding_queue_id_queue_id_fk" FOREIGN KEY ("queue_id") REFERENCES "public"."queue"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_state_binding" ADD CONSTRAINT "project_state_binding_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_state_binding" ADD CONSTRAINT "project_state_binding_state_id_state_id_fk" FOREIGN KEY ("state_id") REFERENCES "public"."state"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_workflow_binding" ADD CONSTRAINT "project_workflow_binding_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_workflow_binding" ADD CONSTRAINT "project_workflow_binding_workflow_id_workflow_id_fk" FOREIGN KEY ("workflow_id") REFERENCES "public"."workflow"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "query_insights_aggregate" ADD CONSTRAINT "query_insights_aggregate_database_id_database_id_fk" FOREIGN KEY ("database_id") REFERENCES "public"."database"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "query_plan_sample" ADD CONSTRAINT "query_plan_sample_database_id_database_id_fk" FOREIGN KEY ("database_id") REFERENCES "public"."database"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "queue" ADD CONSTRAINT "queue_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "queue_message" ADD CONSTRAINT "queue_message_queue_id_queue_id_fk" FOREIGN KEY ("queue_id") REFERENCES "public"."queue"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "queue_message" ADD CONSTRAINT "queue_message_source_project_id_project_id_fk" FOREIGN KEY ("source_project_id") REFERENCES "public"."project"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "queue_message_delivery" ADD CONSTRAINT "queue_message_delivery_message_id_queue_message_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."queue_message"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "queue_message_delivery" ADD CONSTRAINT "queue_message_delivery_deployment_id_deployment_id_fk" FOREIGN KEY ("deployment_id") REFERENCES "public"."deployment"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "queue_usage_log" ADD CONSTRAINT "queue_usage_log_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "queue_usage_log" ADD CONSTRAINT "queue_usage_log_queue_id_queue_id_fk" FOREIGN KEY ("queue_id") REFERENCES "public"."queue"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "repository" ADD CONSTRAINT "repository_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "repository" ADD CONSTRAINT "repository_github_installation_id_github_installation_id_fk" FOREIGN KEY ("github_installation_id") REFERENCES "public"."github_installation"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "request_log" ADD CONSTRAINT "request_log_deployment_id_deployment_id_fk" FOREIGN KEY ("deployment_id") REFERENCES "public"."deployment"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "session" ADD CONSTRAINT "session_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "state" ADD CONSTRAINT "state_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_organization" ADD CONSTRAINT "user_organization_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_organization" ADD CONSTRAINT "user_organization_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow" ADD CONSTRAINT "workflow_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_execution" ADD CONSTRAINT "workflow_execution_workflow_id_workflow_id_fk" FOREIGN KEY ("workflow_id") REFERENCES "public"."workflow"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_execution" ADD CONSTRAINT "workflow_execution_source_project_id_project_id_fk" FOREIGN KEY ("source_project_id") REFERENCES "public"."project"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_step_execution" ADD CONSTRAINT "workflow_step_execution_workflow_execution_id_workflow_execution_id_fk" FOREIGN KEY ("workflow_execution_id") REFERENCES "public"."workflow_execution"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_usage_log" ADD CONSTRAINT "workflow_usage_log_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_usage_log" ADD CONSTRAINT "workflow_usage_log_workflow_id_workflow_id_fk" FOREIGN KEY ("workflow_id") REFERENCES "public"."workflow"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "account_user_id_idx" ON "account" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "build_log_deployment_id_idx" ON "build_log" USING btree ("deployment_id");--> statement-breakpoint
CREATE INDEX "build_log_created_at_idx" ON "build_log" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "cache_organization_id_idx" ON "cache" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "cache_org_name_idx" ON "cache" USING btree ("organization_id","name");--> statement-breakpoint
CREATE INDEX "custom_domain_project_id_idx" ON "custom_domain" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "custom_domain_domain_idx" ON "custom_domain" USING btree ("domain");--> statement-breakpoint
CREATE INDEX "database_organization_id_idx" ON "database" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "database_org_name_idx" ON "database" USING btree ("organization_id","name");--> statement-breakpoint
CREATE INDEX "database_backup_snapshot_db_id_idx" ON "database_backup_snapshot" USING btree ("database_id");--> statement-breakpoint
CREATE INDEX "database_backup_snapshot_created_idx" ON "database_backup_snapshot" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "database_restore_db_id_idx" ON "database_restore" USING btree ("database_id");--> statement-breakpoint
CREATE INDEX "database_restore_status_idx" ON "database_restore" USING btree ("status");--> statement-breakpoint
CREATE INDEX "db_usage_log_organization_id_idx" ON "db_usage_log" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "db_usage_log_database_id_idx" ON "db_usage_log" USING btree ("database_id");--> statement-breakpoint
CREATE INDEX "db_usage_log_processed_at_idx" ON "db_usage_log" USING btree ("processed_at");--> statement-breakpoint
CREATE INDEX "db_usage_log_insights_processed_at_idx" ON "db_usage_log" USING btree ("insights_processed_at");--> statement-breakpoint
CREATE INDEX "db_usage_log_created_at_idx" ON "db_usage_log" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "deployment_project_id_idx" ON "deployment" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "deployment_commit_sha_idx" ON "deployment" USING btree ("commit_sha");--> statement-breakpoint
CREATE INDEX "deployment_branch_idx" ON "deployment" USING btree ("branch");--> statement-breakpoint
CREATE INDEX "deployment_sanitized_branch_idx" ON "deployment" USING btree ("sanitized_branch");--> statement-breakpoint
CREATE INDEX "deployment_pr_number_idx" ON "deployment" USING btree ("pr_number");--> statement-breakpoint
CREATE INDEX "deployment_status_idx" ON "deployment" USING btree ("status");--> statement-breakpoint
CREATE INDEX "deployment_created_at_idx" ON "deployment" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "deployment_url_idx" ON "deployment" USING btree ("url");--> statement-breakpoint
CREATE INDEX "dns_record_org_domain_id_idx" ON "dns_record" USING btree ("organization_domain_id");--> statement-breakpoint
CREATE INDEX "dns_record_name_type_idx" ON "dns_record" USING btree ("name","type");--> statement-breakpoint
CREATE INDEX "dns_record_ploy_routing_idx" ON "dns_record" USING btree ("ploy_routing");--> statement-breakpoint
CREATE INDEX "environment_variable_project_id_idx" ON "environment_variable" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "external_secret_organization_id_idx" ON "external_secret" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "external_secret_org_name_idx" ON "external_secret" USING btree ("organization_id","name");--> statement-breakpoint
CREATE INDEX "external_secret_rule_secret_id_idx" ON "external_secret_rule" USING btree ("external_secret_id");--> statement-breakpoint
CREATE INDEX "external_secret_rule_match_idx" ON "external_secret_rule" USING btree ("match_type","match_value");--> statement-breakpoint
CREATE INDEX "file_storage_organization_id_idx" ON "file_storage" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "file_storage_org_name_idx" ON "file_storage" USING btree ("organization_id","name");--> statement-breakpoint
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
CREATE INDEX "oauth_authorization_code_code_idx" ON "oauth_authorization_code" USING btree ("code");--> statement-breakpoint
CREATE INDEX "oauth_authorization_code_user_id_idx" ON "oauth_authorization_code" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "organization_backup_org_id_idx" ON "organization_backup" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "organization_backup_status_idx" ON "organization_backup" USING btree ("status");--> statement-breakpoint
CREATE INDEX "organization_domain_org_id_idx" ON "organization_domain" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "organization_domain_domain_idx" ON "organization_domain" USING btree ("domain");--> statement-breakpoint
CREATE INDEX "organization_domain_verification_status_idx" ON "organization_domain" USING btree ("verification_status");--> statement-breakpoint
CREATE INDEX "organization_invitation_org_id_idx" ON "organization_invitation" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "organization_invitation_email_idx" ON "organization_invitation" USING btree ("email");--> statement-breakpoint
CREATE INDEX "organization_invitation_token_idx" ON "organization_invitation" USING btree ("token");--> statement-breakpoint
CREATE INDEX "organization_invitation_status_idx" ON "organization_invitation" USING btree ("status");--> statement-breakpoint
CREATE INDEX "passkey_user_id_idx" ON "passkey" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "project_organization_id_idx" ON "project" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "project_repository_id_idx" ON "project" USING btree ("repository_id");--> statement-breakpoint
CREATE INDEX "project_deployment_url_idx" ON "project" USING btree ("deployment_url");--> statement-breakpoint
CREATE INDEX "project_latest_deployment_id_idx" ON "project" USING btree ("latest_deployment_id");--> statement-breakpoint
CREATE INDEX "project_analytics_hourly_project_idx" ON "project_analytics_hourly" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "project_analytics_hourly_deployment_idx" ON "project_analytics_hourly" USING btree ("deployment_id");--> statement-breakpoint
CREATE INDEX "project_analytics_hourly_period_idx" ON "project_analytics_hourly" USING btree ("period_start");--> statement-breakpoint
CREATE INDEX "project_analytics_hourly_project_period_idx" ON "project_analytics_hourly" USING btree ("project_id","period_start");--> statement-breakpoint
CREATE INDEX "project_auth_binding_project_id_idx" ON "project_auth_binding" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "project_auth_binding_database_id_idx" ON "project_auth_binding" USING btree ("database_id");--> statement-breakpoint
CREATE INDEX "project_cache_binding_project_id_idx" ON "project_cache_binding" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "project_cache_binding_cache_id_idx" ON "project_cache_binding" USING btree ("cache_id");--> statement-breakpoint
CREATE INDEX "project_cache_binding_project_binding_idx" ON "project_cache_binding" USING btree ("project_id","binding_name");--> statement-breakpoint
CREATE INDEX "project_database_binding_project_id_idx" ON "project_database_binding" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "project_database_binding_database_id_idx" ON "project_database_binding" USING btree ("database_id");--> statement-breakpoint
CREATE INDEX "project_database_binding_project_binding_idx" ON "project_database_binding" USING btree ("project_id","binding_name");--> statement-breakpoint
CREATE INDEX "project_ext_secret_binding_project_id_idx" ON "project_external_secret_binding" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "project_ext_secret_binding_secret_id_idx" ON "project_external_secret_binding" USING btree ("external_secret_id");--> statement-breakpoint
CREATE INDEX "project_ext_secret_binding_project_binding_idx" ON "project_external_secret_binding" USING btree ("project_id","binding_name");--> statement-breakpoint
CREATE INDEX "project_file_storage_binding_project_id_idx" ON "project_file_storage_binding" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "project_file_storage_binding_fs_id_idx" ON "project_file_storage_binding" USING btree ("file_storage_id");--> statement-breakpoint
CREATE INDEX "project_file_storage_binding_project_binding_idx" ON "project_file_storage_binding" USING btree ("project_id","binding_name");--> statement-breakpoint
CREATE INDEX "project_queue_binding_project_id_idx" ON "project_queue_binding" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "project_queue_binding_queue_id_idx" ON "project_queue_binding" USING btree ("queue_id");--> statement-breakpoint
CREATE INDEX "project_queue_binding_project_binding_idx" ON "project_queue_binding" USING btree ("project_id","binding_name");--> statement-breakpoint
CREATE INDEX "project_state_binding_project_id_idx" ON "project_state_binding" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "project_state_binding_state_id_idx" ON "project_state_binding" USING btree ("state_id");--> statement-breakpoint
CREATE INDEX "project_state_binding_project_binding_idx" ON "project_state_binding" USING btree ("project_id","binding_name");--> statement-breakpoint
CREATE INDEX "project_workflow_binding_project_id_idx" ON "project_workflow_binding" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "project_workflow_binding_workflow_id_idx" ON "project_workflow_binding" USING btree ("workflow_id");--> statement-breakpoint
CREATE INDEX "project_workflow_binding_project_binding_idx" ON "project_workflow_binding" USING btree ("project_id","binding_name");--> statement-breakpoint
CREATE INDEX "query_insights_agg_db_idx" ON "query_insights_aggregate" USING btree ("database_id");--> statement-breakpoint
CREATE INDEX "query_insights_agg_period_idx" ON "query_insights_aggregate" USING btree ("period_start");--> statement-breakpoint
CREATE INDEX "query_insights_agg_db_period_type_idx" ON "query_insights_aggregate" USING btree ("database_id","period_type","period_start");--> statement-breakpoint
CREATE INDEX "query_insights_agg_db_hash_period_idx" ON "query_insights_aggregate" USING btree ("database_id","query_hash","period_type","period_start");--> statement-breakpoint
CREATE INDEX "query_plan_sample_db_idx" ON "query_plan_sample" USING btree ("database_id");--> statement-breakpoint
CREATE INDEX "query_plan_sample_db_hash_idx" ON "query_plan_sample" USING btree ("database_id","query_hash");--> statement-breakpoint
CREATE INDEX "query_plan_sample_created_at_idx" ON "query_plan_sample" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "queue_organization_id_idx" ON "queue" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "queue_org_name_idx" ON "queue" USING btree ("organization_id","name");--> statement-breakpoint
CREATE INDEX "queue_message_queue_idx" ON "queue_message" USING btree ("queue_id");--> statement-breakpoint
CREATE INDEX "queue_message_status_visible_idx" ON "queue_message" USING btree ("status","visible_at");--> statement-breakpoint
CREATE INDEX "queue_message_delivery_message_idx" ON "queue_message_delivery" USING btree ("message_id");--> statement-breakpoint
CREATE INDEX "queue_usage_log_organization_id_idx" ON "queue_usage_log" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "queue_usage_log_queue_id_idx" ON "queue_usage_log" USING btree ("queue_id");--> statement-breakpoint
CREATE INDEX "queue_usage_log_processed_at_idx" ON "queue_usage_log" USING btree ("processed_at");--> statement-breakpoint
CREATE INDEX "queue_usage_log_created_at_idx" ON "queue_usage_log" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "repository_user_id_idx" ON "repository" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "repository_github_id_idx" ON "repository" USING btree ("github_id");--> statement-breakpoint
CREATE INDEX "repository_full_name_idx" ON "repository" USING btree ("full_name");--> statement-breakpoint
CREATE INDEX "repository_github_installation_id_idx" ON "repository" USING btree ("github_installation_id");--> statement-breakpoint
CREATE INDEX "request_log_deployment_id_idx" ON "request_log" USING btree ("deployment_id");--> statement-breakpoint
CREATE INDEX "request_log_created_at_idx" ON "request_log" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "request_log_timestamp_idx" ON "request_log" USING btree ("timestamp");--> statement-breakpoint
CREATE INDEX "request_log_method_idx" ON "request_log" USING btree ("method");--> statement-breakpoint
CREATE INDEX "request_log_processed_at_idx" ON "request_log" USING btree ("processed_at");--> statement-breakpoint
CREATE INDEX "request_log_visitor_hash_idx" ON "request_log" USING btree ("visitor_hash");--> statement-breakpoint
CREATE INDEX "request_log_timestamp_deployment_idx" ON "request_log" USING btree ("timestamp","deployment_id");--> statement-breakpoint
CREATE INDEX "session_user_id_idx" ON "session" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "state_organization_id_idx" ON "state" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "state_org_name_idx" ON "state" USING btree ("organization_id","name");--> statement-breakpoint
CREATE INDEX "user_organization_user_id_idx" ON "user_organization" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "user_organization_organization_id_idx" ON "user_organization" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "whitelist_email_idx" ON "whitelist" USING btree ("email");--> statement-breakpoint
CREATE INDEX "workflow_organization_id_idx" ON "workflow" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "workflow_org_name_idx" ON "workflow" USING btree ("organization_id","name");--> statement-breakpoint
CREATE INDEX "workflow_execution_workflow_idx" ON "workflow_execution" USING btree ("workflow_id");--> statement-breakpoint
CREATE INDEX "workflow_execution_status_idx" ON "workflow_execution" USING btree ("status");--> statement-breakpoint
CREATE INDEX "workflow_step_execution_exec_idx" ON "workflow_step_execution" USING btree ("workflow_execution_id");--> statement-breakpoint
CREATE INDEX "workflow_usage_log_organization_id_idx" ON "workflow_usage_log" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "workflow_usage_log_workflow_id_idx" ON "workflow_usage_log" USING btree ("workflow_id");--> statement-breakpoint
CREATE INDEX "workflow_usage_log_processed_at_idx" ON "workflow_usage_log" USING btree ("processed_at");--> statement-breakpoint
CREATE INDEX "workflow_usage_log_created_at_idx" ON "workflow_usage_log" USING btree ("created_at");
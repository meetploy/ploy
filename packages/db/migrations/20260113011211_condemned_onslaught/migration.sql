CREATE TYPE "public"."backup_status" AS ENUM('active', 'inactive', 'starting', 'stopping', 'error');--> statement-breakpoint
CREATE TYPE "public"."restore_status" AS ENUM('pending', 'in_progress', 'completed', 'failed');--> statement-breakpoint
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
ALTER TABLE "database_backup_snapshot" ADD CONSTRAINT "database_backup_snapshot_database_id_database_id_fk" FOREIGN KEY ("database_id") REFERENCES "public"."database"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "database_restore" ADD CONSTRAINT "database_restore_database_id_database_id_fk" FOREIGN KEY ("database_id") REFERENCES "public"."database"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "database_restore" ADD CONSTRAINT "database_restore_snapshot_id_database_backup_snapshot_id_fk" FOREIGN KEY ("snapshot_id") REFERENCES "public"."database_backup_snapshot"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "database_restore" ADD CONSTRAINT "database_restore_requested_by_user_id_user_id_fk" FOREIGN KEY ("requested_by_user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "organization_backup" ADD CONSTRAINT "organization_backup_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "database_backup_snapshot_db_id_idx" ON "database_backup_snapshot" USING btree ("database_id");--> statement-breakpoint
CREATE INDEX "database_backup_snapshot_created_idx" ON "database_backup_snapshot" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "database_restore_db_id_idx" ON "database_restore" USING btree ("database_id");--> statement-breakpoint
CREATE INDEX "database_restore_status_idx" ON "database_restore" USING btree ("status");--> statement-breakpoint
CREATE INDEX "organization_backup_org_id_idx" ON "organization_backup" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "organization_backup_status_idx" ON "organization_backup" USING btree ("status");
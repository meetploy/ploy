CREATE TYPE "public"."storage_backend" AS ENUM('libsql');--> statement-breakpoint
CREATE TYPE "public"."storage_group_replica_role" AS ENUM('primary', 'replica');--> statement-breakpoint
CREATE TABLE "database_placement" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"database_id" text NOT NULL,
	"storage_group_id" text NOT NULL,
	"namespace" text NOT NULL,
	CONSTRAINT "database_placement_database_id_unique" UNIQUE("database_id"),
	CONSTRAINT "database_placement_group_namespace_unique" UNIQUE("storage_group_id","namespace")
);
--> statement-breakpoint
CREATE TABLE "storage_group" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"backend" "storage_backend" NOT NULL,
	"name" text NOT NULL,
	"region" text DEFAULT 'us-central1' NOT NULL,
	CONSTRAINT "storage_group_name_unique" UNIQUE("name")
);
--> statement-breakpoint
CREATE TABLE "storage_group_replica" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"storage_group_id" text NOT NULL,
	"role" "storage_group_replica_role" NOT NULL,
	"http_url" text,
	"admin_url" text,
	"grpc_url" text,
	CONSTRAINT "storage_group_replica_group_role_unique" UNIQUE("storage_group_id","role")
);
--> statement-breakpoint
ALTER TABLE "database_placement" ADD CONSTRAINT "database_placement_database_id_database_id_fk" FOREIGN KEY ("database_id") REFERENCES "public"."database"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "database_placement" ADD CONSTRAINT "database_placement_storage_group_id_storage_group_id_fk" FOREIGN KEY ("storage_group_id") REFERENCES "public"."storage_group"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "storage_group_replica" ADD CONSTRAINT "storage_group_replica_storage_group_id_storage_group_id_fk" FOREIGN KEY ("storage_group_id") REFERENCES "public"."storage_group"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "database_placement_storage_group_id_idx" ON "database_placement" USING btree ("storage_group_id");--> statement-breakpoint
CREATE INDEX "database_placement_namespace_idx" ON "database_placement" USING btree ("namespace");--> statement-breakpoint
CREATE INDEX "storage_group_backend_idx" ON "storage_group" USING btree ("backend");--> statement-breakpoint
CREATE INDEX "storage_group_region_idx" ON "storage_group" USING btree ("region");--> statement-breakpoint
CREATE INDEX "storage_group_replica_group_id_idx" ON "storage_group_replica" USING btree ("storage_group_id");--> statement-breakpoint
CREATE INDEX "storage_group_replica_role_idx" ON "storage_group_replica" USING btree ("role");
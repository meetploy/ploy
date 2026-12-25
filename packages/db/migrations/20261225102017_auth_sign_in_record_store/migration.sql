CREATE TABLE "auth_sign_in_record_store" (
	"project_id" text COLLATE "C",
	"database_id" text COLLATE "C",
	"next_cleanup_at" timestamp NOT NULL,
	CONSTRAINT "auth_sign_in_record_store_pkey" PRIMARY KEY("project_id","database_id")
);
--> statement-breakpoint
ALTER TABLE "project_auth_binding" ADD COLUMN "sign_in_records_since" timestamp;--> statement-breakpoint
CREATE INDEX "auth_sign_in_record_store_next_cleanup_idx" ON "auth_sign_in_record_store" ("next_cleanup_at");--> statement-breakpoint
ALTER TABLE "auth_sign_in_record_store" ADD CONSTRAINT "auth_sign_in_record_store_database_id_database_id_fkey" FOREIGN KEY ("database_id") REFERENCES "database"("id") ON DELETE CASCADE;
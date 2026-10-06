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
ALTER TABLE "query_plan_sample" ADD CONSTRAINT "query_plan_sample_database_id_database_id_fk" FOREIGN KEY ("database_id") REFERENCES "public"."database"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "query_plan_sample_db_idx" ON "query_plan_sample" USING btree ("database_id");--> statement-breakpoint
CREATE INDEX "query_plan_sample_db_hash_idx" ON "query_plan_sample" USING btree ("database_id","query_hash");--> statement-breakpoint
CREATE INDEX "query_plan_sample_created_at_idx" ON "query_plan_sample" USING btree ("created_at");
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
ALTER TABLE "query_insights_aggregate" ADD CONSTRAINT "query_insights_aggregate_database_id_database_id_fk" FOREIGN KEY ("database_id") REFERENCES "public"."database"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "query_insights_agg_db_idx" ON "query_insights_aggregate" USING btree ("database_id");--> statement-breakpoint
CREATE INDEX "query_insights_agg_period_idx" ON "query_insights_aggregate" USING btree ("period_start");--> statement-breakpoint
CREATE INDEX "query_insights_agg_db_period_type_idx" ON "query_insights_aggregate" USING btree ("database_id","period_type","period_start");--> statement-breakpoint
CREATE INDEX "query_insights_agg_db_hash_period_idx" ON "query_insights_aggregate" USING btree ("database_id","query_hash","period_type","period_start");
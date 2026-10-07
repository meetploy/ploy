CREATE TABLE "live_log" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"deployment_id" text NOT NULL,
	"request_url" text NOT NULL,
	"level" text DEFAULT 'log' NOT NULL,
	"message" jsonb NOT NULL,
	"metadata" jsonb,
	"timestamp" timestamp DEFAULT now() NOT NULL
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
	"timestamp" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "live_log" ADD CONSTRAINT "live_log_deployment_id_deployment_id_fk" FOREIGN KEY ("deployment_id") REFERENCES "public"."deployment"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "request_log" ADD CONSTRAINT "request_log_deployment_id_deployment_id_fk" FOREIGN KEY ("deployment_id") REFERENCES "public"."deployment"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "live_log_deployment_id_idx" ON "live_log" USING btree ("deployment_id");--> statement-breakpoint
CREATE INDEX "live_log_created_at_idx" ON "live_log" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "live_log_timestamp_idx" ON "live_log" USING btree ("timestamp");--> statement-breakpoint
CREATE INDEX "request_log_deployment_id_idx" ON "request_log" USING btree ("deployment_id");--> statement-breakpoint
CREATE INDEX "request_log_created_at_idx" ON "request_log" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "request_log_timestamp_idx" ON "request_log" USING btree ("timestamp");--> statement-breakpoint
CREATE INDEX "request_log_method_idx" ON "request_log" USING btree ("method");
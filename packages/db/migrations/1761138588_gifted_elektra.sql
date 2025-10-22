CREATE TABLE "live_logs" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"deployment_id" text NOT NULL,
	"level" integer DEFAULT 0 NOT NULL,
	"message" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "live_logs" ADD CONSTRAINT "live_logs_deployment_id_deployment_id_fk" FOREIGN KEY ("deployment_id") REFERENCES "public"."deployment"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "live_logs_deployment_id_idx" ON "live_logs" USING btree ("deployment_id");--> statement-breakpoint
CREATE INDEX "live_logs_created_at_idx" ON "live_logs" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "live_logs_level_idx" ON "live_logs" USING btree ("level");
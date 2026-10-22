ALTER TYPE "public"."deployment_log_level" RENAME TO "build_log_level";--> statement-breakpoint
ALTER TABLE "deployment_log" RENAME TO "build_log";--> statement-breakpoint
ALTER TABLE "build_log" DROP CONSTRAINT "deployment_log_deployment_id_deployment_id_fk";
--> statement-breakpoint
DROP INDEX "deployment_log_deployment_id_idx";--> statement-breakpoint
DROP INDEX "deployment_log_created_at_idx";--> statement-breakpoint
ALTER TABLE "build_log" ADD CONSTRAINT "build_log_deployment_id_deployment_id_fk" FOREIGN KEY ("deployment_id") REFERENCES "public"."deployment"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "build_log_deployment_id_idx" ON "build_log" USING btree ("deployment_id");--> statement-breakpoint
CREATE INDEX "build_log_created_at_idx" ON "build_log" USING btree ("created_at");
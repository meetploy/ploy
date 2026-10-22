ALTER TYPE "public"."alarm_entry_status" RENAME TO "timer_entry_status";--> statement-breakpoint
ALTER TABLE "project_alarm_binding" RENAME TO "project_timer_binding";--> statement-breakpoint
ALTER TABLE "alarm" RENAME TO "timer";--> statement-breakpoint
ALTER TABLE "alarm_entry" RENAME TO "timer_entry";--> statement-breakpoint
ALTER TABLE "timer_entry" RENAME COLUMN "alarm_id" TO "timer_id";--> statement-breakpoint
ALTER TABLE "project_timer_binding" RENAME COLUMN "alarm_id" TO "timer_id";--> statement-breakpoint
ALTER TABLE "timer" DROP CONSTRAINT "alarm_organization_id_organization_id_fk";
--> statement-breakpoint
ALTER TABLE "timer_entry" DROP CONSTRAINT "alarm_entry_alarm_id_alarm_id_fk";
--> statement-breakpoint
ALTER TABLE "timer_entry" DROP CONSTRAINT "alarm_entry_organization_id_organization_id_fk";
--> statement-breakpoint
ALTER TABLE "project_timer_binding" DROP CONSTRAINT "project_alarm_binding_project_id_project_id_fk";
--> statement-breakpoint
ALTER TABLE "project_timer_binding" DROP CONSTRAINT "project_alarm_binding_alarm_id_alarm_id_fk";
--> statement-breakpoint
DROP INDEX "alarm_organization_id_idx";--> statement-breakpoint
DROP INDEX "alarm_org_name_idx";--> statement-breakpoint
DROP INDEX "alarm_entry_status_time_idx";--> statement-breakpoint
DROP INDEX "alarm_entry_alarm_id_idx";--> statement-breakpoint
DROP INDEX "project_alarm_binding_project_id_idx";--> statement-breakpoint
DROP INDEX "project_alarm_binding_alarm_id_idx";--> statement-breakpoint
DROP INDEX "project_alarm_binding_project_binding_idx";--> statement-breakpoint
ALTER TABLE "timer_entry" DROP CONSTRAINT "alarm_entry_alarm_id_id_pk";--> statement-breakpoint
ALTER TABLE "timer_entry" ADD CONSTRAINT "timer_entry_timer_id_id_pk" PRIMARY KEY("timer_id","id");--> statement-breakpoint
ALTER TABLE "timer" ADD CONSTRAINT "timer_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "timer_entry" ADD CONSTRAINT "timer_entry_timer_id_timer_id_fk" FOREIGN KEY ("timer_id") REFERENCES "public"."timer"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "timer_entry" ADD CONSTRAINT "timer_entry_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_timer_binding" ADD CONSTRAINT "project_timer_binding_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_timer_binding" ADD CONSTRAINT "project_timer_binding_timer_id_timer_id_fk" FOREIGN KEY ("timer_id") REFERENCES "public"."timer"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "timer_organization_id_idx" ON "timer" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "timer_org_name_idx" ON "timer" USING btree ("organization_id","name");--> statement-breakpoint
CREATE INDEX "timer_entry_status_time_idx" ON "timer_entry" USING btree ("status","scheduled_time");--> statement-breakpoint
CREATE INDEX "timer_entry_timer_id_idx" ON "timer_entry" USING btree ("timer_id");--> statement-breakpoint
CREATE INDEX "project_timer_binding_project_id_idx" ON "project_timer_binding" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "project_timer_binding_timer_id_idx" ON "project_timer_binding" USING btree ("timer_id");--> statement-breakpoint
CREATE INDEX "project_timer_binding_project_binding_idx" ON "project_timer_binding" USING btree ("project_id","binding_name");
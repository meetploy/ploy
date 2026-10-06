ALTER TABLE "project_cron_binding" RENAME COLUMN "last_triggered_minute" TO "last_triggered_tick";--> statement-breakpoint
-- The old column stored epoch-minutes; the new column stores epoch-seconds of
-- the last fired tick. Convert existing values (minutes * 60) so a binding that
-- already fired is not immediately re-triggered on rollout (its stored value
-- would otherwise be far below the current epoch-second and win the claim).
UPDATE "project_cron_binding" SET "last_triggered_tick" = "last_triggered_tick" * 60 WHERE "last_triggered_tick" IS NOT NULL;
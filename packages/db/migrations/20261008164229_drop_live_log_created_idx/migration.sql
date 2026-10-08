-- Build first: dropping the old index takes ACCESS EXCLUSIVE, which would
-- otherwise block readers for the entire index build in this transaction.
CREATE INDEX "live_log_deployment_id_created_at_idx" ON "live_log" ("deployment_id","created_at");--> statement-breakpoint
DROP INDEX "live_log_created_at_idx";

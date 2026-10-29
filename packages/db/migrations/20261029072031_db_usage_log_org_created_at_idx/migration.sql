-- db_usage_log is a large table. Before deploying, pre-create the index without
-- blocking writes, outside a transaction:
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS "db_usage_log_organization_id_created_at_idx" ON "db_usage_log" ("organization_id","created_at");
CREATE INDEX IF NOT EXISTS "db_usage_log_organization_id_created_at_idx" ON "db_usage_log" ("organization_id","created_at");
-- queue_message is a large table. Before deploying, pre-create the index without
-- blocking writes, outside a transaction:
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS "queue_message_claim_idx" ON "queue_message" ("status","queue_id","source_project_id","visible_at");
CREATE INDEX IF NOT EXISTS "queue_message_claim_idx" ON "queue_message" ("status","queue_id","source_project_id","visible_at");

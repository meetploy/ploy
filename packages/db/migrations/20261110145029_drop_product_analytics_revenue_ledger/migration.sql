-- Revenue moves onto product events: copy every retained fact, and every
-- accepted fact still waiting in the inbox, into product_analytics_event before
-- dropping the ledger. Refunds become negative $revenue amounts.
INSERT INTO "product_analytics_event" ("project_id", "event_id", "name", "version", "occurred_at", "received_at", "expires_at", "anonymous_id", "actor_id", "source", "properties", "dimensions")
SELECT f.project_id, f.event_id,
	CASE f.kind WHEN 'purchase' THEN '$purchase' WHEN 'refund' THEN '$refund' ELSE 'subscription' END,
	1, f.occurred_at, f.received_at, f.expires_at, 'revenue:' || f.source_id, NULL, 'server',
	CASE WHEN f.kind = 'subscription'
		THEN jsonb_build_object('subscription_status', f.subscription_status, 'reference_hash', f.reference_hash)
		ELSE jsonb_build_object('$revenue', CASE WHEN f.kind = 'refund' THEN -f.amount_minor ELSE f.amount_minor END, '$currency', f.currency, 'reference_hash', f.reference_hash)
	END,
	'{}'::jsonb
FROM "product_analytics_revenue_fact" f
ON CONFLICT DO NOTHING;--> statement-breakpoint
INSERT INTO "product_analytics_event" ("project_id", "event_id", "name", "version", "occurred_at", "received_at", "expires_at", "anonymous_id", "actor_id", "source", "properties", "dimensions")
SELECT i.project_id, i.event_id,
	CASE i.payload->>'kind' WHEN 'purchase' THEN '$purchase' WHEN 'refund' THEN '$refund' ELSE 'subscription' END,
	1, (i.payload->>'occurredAt')::timestamp, i.received_at, i.expires_at, 'revenue:' || i.source_id, NULL, 'server',
	CASE WHEN i.payload->>'kind' = 'subscription'
		THEN jsonb_build_object('subscription_status', i.payload->>'subscriptionStatus', 'reference_hash', i.payload->>'referenceHash')
		ELSE jsonb_build_object('$revenue', CASE WHEN i.payload->>'kind' = 'refund' THEN -(i.payload->>'amountMinor')::bigint ELSE (i.payload->>'amountMinor')::bigint END, '$currency', i.payload->>'currency', 'reference_hash', i.payload->>'referenceHash')
	END,
	'{}'::jsonb
FROM "product_analytics_revenue_inbox" i
WHERE i.expires_at > now()
ON CONFLICT DO NOTHING;--> statement-breakpoint
INSERT INTO "product_analytics_deleted_event" ("project_id", "scope", "event_id", "deleted_at", "expires_at")
SELECT project_id, 'product', event_id, deleted_at, expires_at
FROM "product_analytics_deleted_event"
WHERE scope LIKE 'revenue:%'
ON CONFLICT DO NOTHING;--> statement-breakpoint
DELETE FROM "product_analytics_deleted_event" WHERE scope LIKE 'revenue:%';--> statement-breakpoint
ALTER TABLE "product_analytics_revenue_outbox" DROP CONSTRAINT "product_analytics_revenue_outbox_8oVTDDXxc8rT_fkey";--> statement-breakpoint
DROP TABLE "product_analytics_revenue_fact";--> statement-breakpoint
DROP TABLE "product_analytics_revenue_inbox";--> statement-breakpoint
DROP TABLE "product_analytics_revenue_outbox";
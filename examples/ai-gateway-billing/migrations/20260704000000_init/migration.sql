-- Organizations own a credit balance. The request path only ever READS this
-- (cached); the balance is written exclusively by the batched billing tick, so
-- there is no per-request contention on this row.
CREATE TABLE IF NOT EXISTS organization (
	id TEXT PRIMARY KEY,
	name TEXT NOT NULL,
	-- Credits are stored as integer micro-dollars (1 credit = $0.000001) to
	-- avoid floating-point drift when summing many tiny inference costs.
	credits_micro INTEGER NOT NULL DEFAULT 0,
	created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now'))
);

-- API keys map an inbound token to an organization.
CREATE TABLE IF NOT EXISTS api_key (
	token TEXT PRIMARY KEY,
	organization_id TEXT NOT NULL REFERENCES organization (id),
	-- Lifetime usage in micro-dollars, also updated only by the billing tick.
	usage_micro INTEGER NOT NULL DEFAULT 0,
	created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now'))
);

-- Append-only log of every inference request. The hot path does a single
-- INSERT here (fire-and-forget via ctx.waitUntil); nothing else is written
-- per request. `processed_at IS NULL` marks rows the billing tick still owes.
CREATE TABLE IF NOT EXISTS request_log (
	id TEXT PRIMARY KEY,
	organization_id TEXT NOT NULL,
	api_key_token TEXT NOT NULL,
	model TEXT NOT NULL,
	input_tokens INTEGER NOT NULL,
	output_tokens INTEGER NOT NULL,
	cost_micro INTEGER NOT NULL,
	created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now')),
	-- Epoch seconds when the billing tick debited this row, or NULL if pending.
	processed_at INTEGER
);

-- The billing tick's claim query filters on this predicate every few seconds;
-- a partial index keeps it scanning only the unprocessed tail.
CREATE INDEX IF NOT EXISTS request_log_unprocessed_idx
	ON request_log (created_at)
	WHERE processed_at IS NULL;

-- Seed one org and key so the example is usable immediately. $5.00 of credits.
INSERT OR IGNORE INTO organization (id, name, credits_micro)
	VALUES ('org_demo', 'Demo Org', 5000000);
INSERT OR IGNORE INTO api_key (token, organization_id)
	VALUES ('sk-demo', 'org_demo');

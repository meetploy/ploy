// AI gateway billing example
// =================================================================
// A primitive, self-contained POC of how to run a high-throughput inference
// gateway on Ploy without letting per-request billing become a write
// bottleneck. The two ideas that make it scale:
//
//   1. The request path never writes to a contended row. Auth + balance are
//      served from CACHE; the only durable write is a single fire-and-forget
//      INSERT into an append-only `request_log` (via ctx.waitUntil, so it is
//      off the response path entirely).
//
//   2. Billing is batched. A cron tick fires every 10 seconds (the "*/10 * * * * *"
//      six-field, second-granularity schedule in ploy.yaml), claims a batch of
//      unprocessed logs in ONE atomic statement, aggregates cost per org in
//      memory, and debits each org's credits with ONE UPDATE per org inside a
//      single db.batch() transaction. So an org row is written ~once per tick
//      instead of once per request.
//
// This is the pattern platforms like llmgateway use, adapted to Ploy's SQLite
// binding (no interactive transactions, no SELECT ... FOR UPDATE — we lean on
// SQLite's single-writer model + UPDATE ... RETURNING instead).

// How many logs one billing tick claims and settles. Bounds the work per tick;
// if the backlog is deeper, the next tick (10s later) drains more.
const BILLING_BATCH_SIZE = 500;

// Cached balances are eventually consistent. This is the maximum staleness of
// the request-path credit gate — an org can overspend by at most
// (TTL x request-rate x avg-cost) before a billing tick + cache refresh catches
// up. That is the accepted tradeoff for not reading/writing credits per request.
const BALANCE_CACHE_TTL_SECONDS = 5;

interface ResolvedKey {
	organizationId: string;
	creditsMicro: number;
}

// Toy token + cost model so the example runs without a real upstream provider.
// Real gateways compute these from the provider's usage response.
const MICRO_PER_TOKEN = 2; // $0.000002 / token

function estimateTokens(text: string): number {
	// ~4 characters per token is a decent rough heuristic.
	return Math.max(1, Math.ceil(text.length / 4));
}

async function resolveKey(
	env: PloyEnv,
	token: string,
): Promise<ResolvedKey | null> {
	// Hot path: try the cache first. On a miss, fall back to one DB read and
	// repopulate. Under load the vast majority of requests hit the cache.
	const cacheKey = `key:${token}`;
	const cached = await env.CACHE.get(cacheKey);
	if (cached !== null) {
		try {
			return JSON.parse(cached) as ResolvedKey;
		} catch {
			// Corrupt cache entry: fall through to the DB read below, which
			// overwrites it with a valid value. Never 500 the hot path on this.
		}
	}

	const row = await env.DB.prepare(
		`SELECT k.organization_id AS organizationId, o.credits_micro AS creditsMicro
		 FROM api_key k
		 JOIN organization o ON o.id = k.organization_id
		 WHERE k.token = ?`,
	)
		.bind(token)
		.first<ResolvedKey>();

	if (!row) {
		return null;
	}

	await env.CACHE.set(cacheKey, JSON.stringify(row), {
		ttl: BALANCE_CACHE_TTL_SECONDS,
	});
	return row;
}

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json" },
	});
}

async function handleInference(
	request: Request,
	env: PloyEnv,
	ctx: ExecutionContext,
): Promise<Response> {
	const auth = request.headers.get("authorization") ?? "";
	const token = auth.replace(/^Bearer\s+/i, "").trim();
	if (!token) {
		return jsonResponse({ error: "Missing Authorization bearer token" }, 401);
	}

	const key = await resolveKey(env, token);
	if (!key) {
		return jsonResponse({ error: "Invalid API key" }, 401);
	}

	// Approximate, cache-based credit gate. Cheap and lock-free: a stale zero
	// rejects, a stale positive admits. Precise settlement happens in the tick.
	if (key.creditsMicro <= 0) {
		return jsonResponse({ error: "Insufficient credits" }, 402);
	}

	const body = (await request.json().catch(() => ({}))) as {
		model?: string;
		prompt?: string;
	};
	const model = body.model ?? "demo-model";
	const prompt = body.prompt ?? "";

	// "Call the provider." A real gateway would proxy/stream to the upstream
	// here; we synthesize a reply so the example is dependency-free.
	const completion = `Echo(${model}): ${prompt}`;
	const inputTokens = estimateTokens(prompt);
	const outputTokens = estimateTokens(completion);
	const costMicro = (inputTokens + outputTokens) * MICRO_PER_TOKEN;

	// The ONLY durable write on the request path: an append-only log insert,
	// fire-and-forget so it never delays the response. It carries the cost; the
	// billing tick turns these rows into balance debits later.
	ctx.waitUntil(
		env.DB.prepare(
			`INSERT INTO request_log
			 (id, organization_id, api_key_token, model, input_tokens, output_tokens, cost_micro)
			 VALUES (?, ?, ?, ?, ?, ?, ?)`,
		)
			.bind(
				crypto.randomUUID(),
				key.organizationId,
				token,
				model,
				inputTokens,
				outputTokens,
				costMicro,
			)
			.run(),
	);

	return jsonResponse({
		model,
		completion,
		usage: {
			input_tokens: inputTokens,
			output_tokens: outputTokens,
			cost_micro: costMicro,
		},
	});
}

async function handleUsage(env: PloyEnv): Promise<Response> {
	const org = await env.DB.prepare(
		`SELECT id, name, credits_micro AS creditsMicro FROM organization ORDER BY id`,
	).all<{ id: string; name: string; creditsMicro: number }>();

	const pending = await env.DB.prepare(
		`SELECT COUNT(*) AS n FROM request_log WHERE processed_at IS NULL`,
	).first<number>("n");

	return jsonResponse({
		organizations: org.results,
		pendingLogs: pending ?? 0,
	});
}

// Billing tick: claim -> aggregate -> settle. Runs every 10s via the
// BILLING_TICK cron. Safe to overlap with itself: the claim UPDATE below hands
// each row to exactly one run, so two concurrent ticks settle disjoint batches.
async function settleUsage(env: PloyEnv): Promise<void> {
	const nowSeconds = Math.floor(Date.now() / 1000);

	// Claim a batch atomically. Because SQLite serializes writers, this
	// UPDATE ... RETURNING both selects the pending tail and marks it claimed in
	// one statement — the equivalent of SELECT ... FOR UPDATE SKIP LOCKED on
	// Postgres, without needing an interactive transaction.
	const claimed = await env.DB.prepare(
		`UPDATE request_log
		 SET processed_at = ?
		 WHERE id IN (
		   SELECT id FROM request_log
		   WHERE processed_at IS NULL
		   ORDER BY created_at
		   LIMIT ?
		 )
		 RETURNING organization_id AS organizationId, api_key_token AS apiKeyToken, cost_micro AS costMicro`,
	)
		.bind(nowSeconds, BILLING_BATCH_SIZE)
		.all<{ organizationId: string; apiKeyToken: string; costMicro: number }>();

	if (claimed.results.length === 0) {
		return;
	}

	// Aggregate cost per org and per key in memory. N log rows collapse into at
	// most (#orgs) + (#keys) row writes.
	const orgCost = new Map<string, number>();
	const keyCost = new Map<string, number>();
	for (const row of claimed.results) {
		orgCost.set(
			row.organizationId,
			(orgCost.get(row.organizationId) ?? 0) + row.costMicro,
		);
		keyCost.set(
			row.apiKeyToken,
			(keyCost.get(row.apiKeyToken) ?? 0) + row.costMicro,
		);
	}

	// One atomic transaction: one debit per org, one usage bump per key. Atomic
	// SQL arithmetic (credits_micro - ?) avoids any read-modify-write race.
	const statements: DBPreparedStatement[] = [];
	for (const [orgId, cost] of orgCost) {
		statements.push(
			env.DB.prepare(
				`UPDATE organization SET credits_micro = credits_micro - ? WHERE id = ?`,
			).bind(cost, orgId),
		);
	}
	for (const [apiKeyToken, cost] of keyCost) {
		statements.push(
			env.DB.prepare(
				`UPDATE api_key SET usage_micro = usage_micro + ? WHERE token = ?`,
			).bind(cost, apiKeyToken),
		);
	}
	await env.DB.batch(statements);

	// Refresh cached balances so the request-path gate reflects the new totals
	// promptly. Reads the fresh value and rewrites the cache entry per org.
	for (const orgId of orgCost.keys()) {
		const fresh = await env.DB.prepare(
			`SELECT k.token AS token, o.credits_micro AS creditsMicro
			 FROM api_key k
			 JOIN organization o ON o.id = k.organization_id
			 WHERE k.organization_id = ?`,
		)
			.bind(orgId)
			.all<{ token: string; creditsMicro: number }>();

		for (const { token, creditsMicro } of fresh.results) {
			await env.CACHE.set(
				`key:${token}`,
				JSON.stringify({ organizationId: orgId, creditsMicro }),
				{ ttl: BALANCE_CACHE_TTL_SECONDS },
			);
		}
	}

	// eslint-disable-next-line no-console
	console.log(
		`[billing] settled ${claimed.results.length} logs across ${orgCost.size} org(s)`,
	);
}

export default {
	async fetch(request, env, ctx) {
		const url = new URL(request.url);

		if (url.pathname === "/v1/chat/completions" && request.method === "POST") {
			return await handleInference(request, env, ctx);
		}

		if (url.pathname === "/usage") {
			return await handleUsage(env);
		}

		const readme = `# AI Gateway Billing Example

High-throughput inference gateway with batched, lock-free billing.

## Send an inference request (billed later, in bulk)

\`\`\`sh
curl -X POST ${url.origin}/v1/chat/completions \\
  -H 'authorization: Bearer sk-demo' \\
  -H 'content-type: application/json' \\
  -d '{"model":"demo-model","prompt":"hello world"}'
\`\`\`

## Watch credits get debited by the 10s billing tick

\`\`\`sh
curl ${url.origin}/usage
\`\`\`

Fire many requests, then poll \`/usage\`: pendingLogs rises immediately, and
credits_micro drops in steps every ~10 seconds as the BILLING_TICK cron settles
each batch — never once-per-request.
`;
		return new Response(readme, {
			headers: { "Content-Type": "text/markdown; charset=utf-8" },
		});
	},

	// Fired by the BILLING_TICK cron ("*/10 * * * * *") every 10 seconds.
	async scheduled(_event, env) {
		await settleUsage(env);
	},
} satisfies Ploy;

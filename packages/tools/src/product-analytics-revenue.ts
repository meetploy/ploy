import {
	createHash,
	createHmac,
	randomBytes,
	timingSafeEqual,
} from "node:crypto";

import { HTTPException } from "hono/http-exception";

import { redisClient } from "@meetploy/cache";
import {
	db,
	ProjectStatus,
	productAnalyticsBudget,
	productAnalyticsRevenueSource,
	productAnalyticsRevenueInbox,
	productAnalyticsRevenueOutbox,
	productAnalyticsRevenueFact,
	sql,
	withStatementTimeout,
} from "@meetploy/db";

import {
	deletedEventIds,
	revenueEventScope,
} from "./product-analytics-deletion.js";

import type { ProductAnalyticsRevenuePayload } from "@meetploy/db";

export const MAX_REVENUE_BYTES = 4096;
const DAY = 86400000;
const currencies = new Set(Intl.supportedValuesOf("currency"));
const opaque = /^[A-Za-z0-9_-]{1,128}$/;
export function revenueSignature(
	secret: string,
	timestamp: string,
	raw: string,
) {
	return createHmac("sha256", secret)
		.update(`${timestamp}.${raw}`)
		.digest("hex");
}
export function verifyRevenueSignature(
	secret: string,
	timestamp: string,
	signature: string,
	raw: string,
	now = new Date(),
) {
	if (
		!/^\d{10}$/.test(timestamp) ||
		Math.abs(now.getTime() - Number(timestamp) * 1000) > 300000 ||
		!/^[a-f0-9]{64}$/.test(signature)
	) {
		throw new HTTPException(401, {
			message: "Invalid or expired revenue signature",
		});
	}
	const expected = Buffer.from(revenueSignature(secret, timestamp, raw), "hex");
	if (!timingSafeEqual(expected, Buffer.from(signature, "hex"))) {
		throw new HTTPException(401, {
			message: "Invalid or expired revenue signature",
		});
	}
}
export function normalizeRevenueFact(
	input: unknown,
	now = new Date(),
): ProductAnalyticsRevenuePayload {
	const bad = () =>
		new HTTPException(400, {
			message:
				"Invalid normalized revenue fact; use opaque non-PII identifiers, ISO currency and integer minor units",
		});
	if (!input || typeof input !== "object" || Array.isArray(input)) {
		throw bad();
	}
	const p = input as Record<string, unknown>;
	const keys = [
		"eventId",
		"kind",
		"occurredAt",
		"currency",
		"amountMinor",
		"reference",
		"subscriptionStatus",
	];
	if (
		Object.keys(p).some((k) => !keys.includes(k)) ||
		typeof p.eventId !== "string" ||
		!opaque.test(p.eventId) ||
		typeof p.reference !== "string" ||
		!opaque.test(p.reference) ||
		typeof p.kind !== "string" ||
		!["purchase", "refund", "subscription"].includes(p.kind) ||
		typeof p.currency !== "string" ||
		!currencies.has(p.currency) ||
		typeof p.amountMinor !== "number" ||
		!Number.isSafeInteger(p.amountMinor) ||
		p.amountMinor < 0 ||
		p.amountMinor > 1000000000000 ||
		typeof p.occurredAt !== "string" ||
		!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(p.occurredAt)
	) {
		throw bad();
	}
	const occurredAt = new Date(p.occurredAt);
	if (
		!Number.isFinite(occurredAt.getTime()) ||
		occurredAt.toISOString().slice(0, 19) !== p.occurredAt.slice(0, 19) ||
		occurredAt.getTime() > now.getTime() + 300000 ||
		occurredAt.getTime() <= now.getTime() - 30 * DAY
	) {
		throw bad();
	}
	if (
		p.kind === "subscription"
			? p.amountMinor !== 0 ||
				typeof p.subscriptionStatus !== "string" ||
				!["active", "paused", "canceled"].includes(p.subscriptionStatus)
			: p.amountMinor === 0 || p.subscriptionStatus !== undefined
	) {
		throw bad();
	}
	return {
		eventId: p.eventId,
		kind: p.kind as ProductAnalyticsRevenuePayload["kind"],
		occurredAt: occurredAt.toISOString(),
		currency: p.currency,
		amountMinor: p.amountMinor,
		referenceHash: createHash("sha256").update(p.reference).digest("hex"),
		...(p.kind === "subscription"
			? {
					subscriptionStatus:
						p.subscriptionStatus as ProductAnalyticsRevenuePayload["subscriptionStatus"],
				}
			: {}),
	};
}
export async function revenueRateLimit(
	scope: string,
	limit: number,
	now = new Date(),
) {
	try {
		const n = Number(
			await redisClient.eval(
				"local n=redis.call('INCR',KEYS[1]); if n==1 then redis.call('EXPIRE',KEYS[1],120) end; return n",
				1,
				`product-analytics:revenue:${scope}:${Math.floor(now.getTime() / 60000)}`,
			),
		);
		if (!Number.isFinite(n) || n > limit) {
			throw new HTTPException(429, { message: "Revenue rate limit exceeded" });
		}
	} catch (error) {
		if (error instanceof HTTPException) {
			throw error;
		}
		throw new HTTPException(503, {
			message: "Revenue admission control unavailable",
		});
	}
}
export async function createRevenueSource(
	projectId: string,
	name: string,
	now = new Date(),
) {
	return await withStatementTimeout(2500, async (tx) => {
		await tx.execute(
			sql`select pg_advisory_xact_lock(hashtextextended(${`product-analytics:${projectId}`},0))`,
		);
		const config = await tx.query.productAnalyticsConfig.findFirst({
			where: { projectId },
		});
		if (!config?.enabled) {
			throw new HTTPException(409, {
				message: "Enable analytics before creating a revenue source",
			});
		}
		const sources = await tx.query.productAnalyticsRevenueSource.findMany({
			where: { projectId },
			limit: 11,
		});
		if (sources.length >= 10) {
			throw new HTTPException(409, {
				message: "Maximum 10 revenue sources including revoked sources",
			});
		}
		const secret = randomBytes(32).toString("base64url");
		const [source] = await tx
			.insert(productAnalyticsRevenueSource)
			.values({
				projectId,
				name,
				signingSecret: secret,
				lawfulBasisAcknowledgedAt: now,
			})
			.returning({
				id: productAnalyticsRevenueSource.id,
				name: productAnalyticsRevenueSource.name,
				createdAt: productAnalyticsRevenueSource.createdAt,
			});
		return { ...source, signingSecret: secret };
	});
}
export async function changeRevenueSource(
	projectId: string,
	sourceId: string,
	action: "rotate" | "revoke" | "delete",
) {
	return await withStatementTimeout(2500, async (tx) => {
		await tx.execute(
			sql`select pg_advisory_xact_lock(hashtextextended(${`product-analytics:${projectId}`},0))`,
		);
		const source = await tx.query.productAnalyticsRevenueSource.findFirst({
			where: { id: sourceId, projectId },
		});
		if (!source) {
			throw new HTTPException(404, { message: "Revenue source not found" });
		}
		const where = sql`${productAnalyticsRevenueSource.id}=${sourceId} AND ${productAnalyticsRevenueSource.projectId}=${projectId}`;
		if (action === "delete") {
			await tx.delete(productAnalyticsRevenueSource).where(where);
			return { success: true };
		}
		if (action === "revoke") {
			await tx
				.update(productAnalyticsRevenueSource)
				.set({ revokedAt: new Date() })
				.where(where);
			return { success: true };
		}
		if (source.revokedAt) {
			throw new HTTPException(409, {
				message: "Revoked sources cannot be rotated",
			});
		}
		const signingSecret = randomBytes(32).toString("base64url");
		await tx
			.update(productAnalyticsRevenueSource)
			.set({ signingSecret })
			.where(where);
		return { success: true, signingSecret };
	});
}
export async function ingestRevenueFact(
	sourceId: string,
	timestamp: string,
	signature: string,
	raw: string,
	now = new Date(),
) {
	if (Buffer.byteLength(raw) > MAX_REVENUE_BYTES) {
		throw new HTTPException(413, { message: "Revenue fact exceeds 4 KiB" });
	}
	await revenueRateLimit("public", 2000, now);
	const source = await db.query.productAnalyticsRevenueSource.findFirst({
		where: { id: sourceId, revokedAt: { isNull: true } },
	});
	if (!source) {
		throw new HTTPException(401, { message: "Invalid revenue source" });
	}
	verifyRevenueSignature(source.signingSecret, timestamp, signature, raw, now);
	let input: unknown;
	try {
		input = JSON.parse(raw);
	} catch {
		throw new HTTPException(400, { message: "Invalid revenue JSON" });
	}
	const payload = normalizeRevenueFact(input, now);
	const payloadHash = createHash("sha256").update(raw).digest("hex");
	await revenueRateLimit(`ingest:${source.projectId}`, 120, now);
	return await withStatementTimeout(2500, async (tx) => {
		await tx.execute(
			sql`select pg_advisory_xact_lock(hashtextextended(${`product-analytics:${source.projectId}`},0))`,
		);
		const active = await tx.query.productAnalyticsRevenueSource.findFirst({
			where: {
				id: sourceId,
				projectId: source.projectId,
				revokedAt: { isNull: true },
			},
		});
		if (!active || active.signingSecret !== source.signingSecret) {
			throw new HTTPException(401, {
				message: "Revenue source changed; sign again",
			});
		}
		const config = await tx.query.productAnalyticsConfig.findFirst({
			where: { projectId: source.projectId },
		});
		const project = await tx.query.project.findFirst({
			where: { id: source.projectId, status: { ne: ProjectStatus.DELETED } },
		});
		if (!config?.enabled || !project) {
			throw new HTTPException(403, { message: "Revenue collection disabled" });
		}
		const scopedPayload = {
			...payload,
			referenceHash: createHmac("sha256", config.pseudonymSecret)
				.update(
					JSON.stringify([
						"product-analytics-revenue-reference:v1",
						source.projectId,
						sourceId,
						payload.referenceHash,
					]),
				)
				.digest("hex"),
		};
		const expiresAt = new Date(
			new Date(payload.occurredAt).getTime() + config.retentionDays * DAY,
		);
		if (expiresAt <= now) {
			throw new HTTPException(400, {
				message: "Revenue fact is outside project retention",
			});
		}
		const deleted = await deletedEventIds(
			tx,
			source.projectId,
			revenueEventScope(sourceId),
			[payload.eventId],
		);
		if (deleted.size) {
			return { accepted: false, duplicate: true };
		}
		const existing = await tx.query.productAnalyticsRevenueInbox.findFirst({
			where: { sourceId, eventId: payload.eventId },
		});
		if (existing) {
			if (existing.payloadHash !== payloadHash) {
				throw new HTTPException(409, {
					message: "Revenue event ID already used for different payload",
				});
			}
			return { accepted: false, duplicate: true };
		}
		const month = now.toISOString().slice(0, 7);
		await tx
			.insert(productAnalyticsBudget)
			.values({ projectId: source.projectId, month, events: 0 })
			.onConflictDoNothing();
		const budget = await tx.query.productAnalyticsBudget.findFirst({
			where: { projectId: source.projectId, month },
		});
		if (!budget) {
			throw new HTTPException(503, { message: "Revenue budget unavailable" });
		}
		if (budget.events >= config.monthlyEventLimit) {
			throw new HTTPException(429, {
				message: "Project monthly analytics limit reached",
			});
		}
		const [inbox] = await tx
			.insert(productAnalyticsRevenueInbox)
			.values({
				sourceId,
				projectId: source.projectId,
				eventId: payload.eventId,
				payloadHash,
				payload: scopedPayload,
				expiresAt,
				receivedAt: now,
			})
			.returning({ id: productAnalyticsRevenueInbox.id });
		await tx
			.insert(productAnalyticsRevenueOutbox)
			.values({ inboxId: inbox.id });
		await tx
			.update(productAnalyticsBudget)
			.set({ events: budget.events + 1 })
			.where(
				sql`${productAnalyticsBudget.projectId}=${source.projectId} AND ${productAnalyticsBudget.month}=${month}`,
			);
		return { accepted: true, duplicate: false };
	});
}
export async function processRevenueOutbox(limit = 100, now = new Date()) {
	const bounded = Math.min(1000, Math.max(1, Math.floor(limit)));
	return await withStatementTimeout(5000, async (tx) => {
		const pending = await tx.execute<{ inbox_id: string }>(
			sql`SELECT inbox_id FROM ${productAnalyticsRevenueOutbox} ORDER BY created_at LIMIT ${bounded} FOR UPDATE SKIP LOCKED`,
		);
		for (const row of pending.rows) {
			const inbox = await tx.query.productAnalyticsRevenueInbox.findFirst({
				where: { id: row.inbox_id },
			});
			if (inbox && inbox.expiresAt > now) {
				const p = inbox.payload;
				await tx
					.insert(productAnalyticsRevenueFact)
					.values({
						sourceId: inbox.sourceId,
						projectId: inbox.projectId,
						eventId: p.eventId,
						kind: p.kind,
						occurredAt: new Date(p.occurredAt),
						receivedAt: inbox.receivedAt,
						expiresAt: inbox.expiresAt,
						currency: p.currency,
						amountMinor: p.amountMinor,
						referenceHash: p.referenceHash,
						subscriptionStatus: p.subscriptionStatus,
					})
					.onConflictDoNothing();
			}
			await tx
				.delete(productAnalyticsRevenueOutbox)
				.where(sql`${productAnalyticsRevenueOutbox.inboxId}=${row.inbox_id}`);
		}
		return pending.rows.length;
	});
}
export async function cleanupRevenueFacts(limit = 1000, now = new Date()) {
	const bounded = Math.min(10000, Math.max(1, Math.floor(limit)));
	const timestamp = now.toISOString();
	await withStatementTimeout(5000, async (tx) => {
		await tx.execute(
			sql`DELETE FROM ${productAnalyticsRevenueInbox} WHERE ctid IN (SELECT i.ctid FROM ${productAnalyticsRevenueInbox} i JOIN product_analytics_config c ON c.project_id=i.project_id WHERE i.expires_at<=${timestamp}::timestamp OR (i.payload->>'occurredAt')::timestamp<=${timestamp}::timestamp-c.retention_days*INTERVAL '1 day' ORDER BY i.expires_at LIMIT ${bounded} FOR UPDATE OF i SKIP LOCKED)`,
		);
		await tx.execute(
			sql`DELETE FROM ${productAnalyticsRevenueFact} WHERE ctid IN (SELECT f.ctid FROM ${productAnalyticsRevenueFact} f JOIN product_analytics_config c ON c.project_id=f.project_id WHERE f.expires_at<=${timestamp}::timestamp OR f.occurred_at<=${timestamp}::timestamp-c.retention_days*INTERVAL '1 day' ORDER BY f.expires_at LIMIT ${bounded} FOR UPDATE OF f SKIP LOCKED)`,
		);
	});
}
export type RevenueFact = typeof productAnalyticsRevenueFact.$inferSelect;
export function summarizeRevenue(facts: RevenueFact[]) {
	const groups = new Map<
		string,
		{
			currency: string;
			purchases: number;
			refunds: number;
			purchasesMinor: bigint;
			refundsMinor: bigint;
			subscriptionEvents: number;
		}
	>();
	for (const fact of facts) {
		const group = groups.get(fact.currency) ?? {
			currency: fact.currency,
			purchases: 0,
			refunds: 0,
			purchasesMinor: 0n,
			refundsMinor: 0n,
			subscriptionEvents: 0,
		};
		if (fact.kind === "purchase") {
			group.purchases++;
			group.purchasesMinor += BigInt(fact.amountMinor);
		} else if (fact.kind === "refund") {
			group.refunds++;
			group.refundsMinor += BigInt(fact.amountMinor);
		} else {
			group.subscriptionEvents++;
		}
		groups.set(fact.currency, group);
	}
	return [...groups.values()]
		.sort((a, b) => a.currency.localeCompare(b.currency))
		.map((g) => ({
			...g,
			purchasesMinor: g.purchasesMinor.toString(),
			refundsMinor: g.refundsMinor.toString(),
			netMinor: (g.purchasesMinor - g.refundsMinor).toString(),
			mrrMinor: null,
		}));
}
export async function readRevenueFacts(
	projectId: string,
	start: Date,
	end: Date,
	now = new Date(),
) {
	const startMs = start.getTime();
	const endMs = end.getTime();
	const nowMs = now.getTime();
	if (
		!Number.isFinite(startMs) ||
		!Number.isFinite(endMs) ||
		!Number.isFinite(nowMs) ||
		startMs >= endMs ||
		endMs - startMs > 30 * DAY ||
		endMs > nowMs + 300000
	) {
		throw new HTTPException(400, {
			message: "Invalid revenue range (maximum 30 days)",
		});
	}
	await revenueRateLimit(`query:${projectId}`, 30, new Date(nowMs));
	const config = await db.query.productAnalyticsConfig.findFirst({
		where: { projectId },
	});
	if (!config) {
		return [];
	}
	const events = await db.query.productAnalyticsRevenueFact.findMany({
		where: {
			projectId,
			occurredAt: {
				gte: new Date(Math.max(startMs, nowMs - config.retentionDays * DAY)),
				lt: new Date(endMs),
			},
			expiresAt: { gt: new Date(nowMs) },
		},
		orderBy: { occurredAt: "desc", eventId: "desc" },
		limit: 50001,
	});
	if (events.length > 50000) {
		throw new HTTPException(413, {
			message: "Revenue query too large; shorten the time range",
		});
	}
	return events;
}

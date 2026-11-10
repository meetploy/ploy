import { createHash, createHmac, timingSafeEqual } from "node:crypto";

import { HTTPException } from "hono/http-exception";

import { redisClient } from "@meetploy/cache";
import {
	db,
	ProjectStatus,
	productAnalyticsBudget,
	productAnalyticsEvent,
	productAnalyticsRevenueSource,
	sql,
	withStatementTimeout,
} from "@meetploy/db";

import {
	deletedEventIds,
	PRODUCT_EVENT_SCOPE,
} from "./product-analytics-deletion.js";
import {
	CURRENCY_PROPERTY,
	isCurrency,
	PURCHASE_EVENT,
	REFUND_EVENT,
	REVENUE_PROPERTY,
} from "./product-analytics-validation.js";

/** A fact sent to the legacy signed bridge, stored as a product event. */
export interface SignedRevenueFact {
	eventId: string;
	kind: "purchase" | "refund" | "subscription";
	occurredAt: string;
	currency: string;
	amountMinor: number;
	referenceHash: string;
	subscriptionStatus?: "active" | "paused" | "canceled";
}

export const MAX_REVENUE_BYTES = 4096;
const DAY = 86400000;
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
): SignedRevenueFact {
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
		!isCurrency(p.currency) ||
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
		kind: p.kind as SignedRevenueFact["kind"],
		occurredAt: occurredAt.toISOString(),
		currency: p.currency,
		amountMinor: p.amountMinor,
		referenceHash: createHash("sha256").update(p.reference).digest("hex"),
		...(p.kind === "subscription"
			? {
					subscriptionStatus:
						p.subscriptionStatus as SignedRevenueFact["subscriptionStatus"],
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
export async function changeRevenueSource(
	projectId: string,
	sourceId: string,
	action: "revoke" | "delete",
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
		await tx
			.update(productAnalyticsRevenueSource)
			.set({ revokedAt: new Date() })
			.where(where);
		return { success: true };
	});
}
/**
 * Legacy signed bridge: verifies the signature and stores the fact as a
 * server product event, so it is reported, retained and deleted like every
 * other revenue event. Prefer sending revenue on server events.
 */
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
		const occurredAt = new Date(payload.occurredAt);
		const expiresAt = new Date(
			occurredAt.getTime() + config.retentionDays * DAY,
		);
		if (expiresAt <= now) {
			throw new HTTPException(400, {
				message: "Revenue fact is outside project retention",
			});
		}
		const deleted = await deletedEventIds(
			tx,
			source.projectId,
			PRODUCT_EVENT_SCOPE,
			[payload.eventId],
		);
		if (deleted.size) {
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
		const referenceHash = createHmac("sha256", config.pseudonymSecret)
			.update(
				JSON.stringify([
					"product-analytics-revenue-reference:v1",
					source.projectId,
					sourceId,
					payload.referenceHash,
				]),
			)
			.digest("hex");
		const inserted = await tx
			.insert(productAnalyticsEvent)
			.values({
				projectId: source.projectId,
				eventId: payload.eventId,
				name: signedFactEventName(payload.kind),
				version: 1,
				occurredAt,
				receivedAt: now,
				expiresAt,
				anonymousId: `revenue:${sourceId}`,
				actorId: null,
				source: "server",
				properties:
					payload.kind === "subscription"
						? {
								subscription_status: payload.subscriptionStatus ?? null,
								reference_hash: referenceHash,
							}
						: {
								[REVENUE_PROPERTY]:
									payload.kind === "refund"
										? -payload.amountMinor
										: payload.amountMinor,
								[CURRENCY_PROPERTY]: payload.currency,
								reference_hash: referenceHash,
							},
				dimensions: {},
			})
			.onConflictDoNothing()
			.returning({ eventId: productAnalyticsEvent.eventId });
		if (!inserted.length) {
			return { accepted: false, duplicate: true };
		}
		await tx
			.update(productAnalyticsBudget)
			.set({ events: budget.events + 1 })
			.where(
				sql`${productAnalyticsBudget.projectId}=${source.projectId} AND ${productAnalyticsBudget.month}=${month}`,
			);
		return { accepted: true, duplicate: false };
	});
}
function signedFactEventName(kind: SignedRevenueFact["kind"]) {
	return kind === "purchase"
		? PURCHASE_EVENT
		: kind === "refund"
			? REFUND_EVENT
			: "subscription";
}
export interface RevenueEvent {
	eventId: string;
	name: string;
	occurredAt: Date;
	receivedAt: Date;
	currency: string;
	amountMinor: number;
}
/** The revenue an event carries, or null for an event without money. */
export function eventRevenue(
	properties: Record<string, string | number | boolean | null>,
): { amountMinor: number; currency: string } | null {
	const amountMinor = properties[REVENUE_PROPERTY];
	const currency = properties[CURRENCY_PROPERTY];
	return typeof amountMinor === "number" &&
		Number.isSafeInteger(amountMinor) &&
		typeof currency === "string"
		? { amountMinor, currency }
		: null;
}
/** Per-currency totals: positive amounts are purchases, negative ones refunds. */
export function summarizeRevenue(events: RevenueEvent[]) {
	const groups = new Map<
		string,
		{
			currency: string;
			purchases: number;
			refunds: number;
			purchasesMinor: bigint;
			refundsMinor: bigint;
		}
	>();
	for (const event of events) {
		const group = groups.get(event.currency) ?? {
			currency: event.currency,
			purchases: 0,
			refunds: 0,
			purchasesMinor: 0n,
			refundsMinor: 0n,
		};
		if (event.amountMinor < 0) {
			group.refunds++;
			group.refundsMinor -= BigInt(event.amountMinor);
		} else {
			group.purchases++;
			group.purchasesMinor += BigInt(event.amountMinor);
		}
		groups.set(event.currency, group);
	}
	return [...groups.values()]
		.sort((a, b) => a.currency.localeCompare(b.currency))
		.map((g) => ({
			...g,
			purchasesMinor: g.purchasesMinor.toString(),
			refundsMinor: g.refundsMinor.toString(),
			netMinor: (g.purchasesMinor - g.refundsMinor).toString(),
		}));
}
/** Retained events that carry revenue, newest first. */
export async function readRevenueEvents(
	projectId: string,
	start: Date,
	end: Date,
	now = new Date(),
): Promise<RevenueEvent[]> {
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
	const events = await db.query.productAnalyticsEvent.findMany({
		where: {
			projectId,
			occurredAt: {
				gte: new Date(Math.max(startMs, nowMs - config.retentionDays * DAY)),
				lt: new Date(endMs),
			},
			expiresAt: { gt: new Date(nowMs) },
			RAW: (event) => sql`${event.properties} ? ${REVENUE_PROPERTY}`,
		},
		columns: {
			eventId: true,
			name: true,
			occurredAt: true,
			receivedAt: true,
			properties: true,
		},
		orderBy: { occurredAt: "desc", eventId: "desc" },
		limit: 50001,
	});
	if (events.length > 50000) {
		throw new HTTPException(413, {
			message: "Revenue query too large; shorten the time range",
		});
	}
	return events.flatMap(({ properties, ...event }) => {
		const revenue = eventRevenue(properties);
		return revenue ? [{ ...event, ...revenue }] : [];
	});
}

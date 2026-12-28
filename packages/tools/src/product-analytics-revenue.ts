import { HTTPException } from "hono/http-exception";

import { redisClient } from "@meetploy/cache";
import { db, sql } from "@meetploy/db";

import {
	CURRENCY_PROPERTY,
	REVENUE_PROPERTY,
} from "./product-analytics-validation.js";

const DAY = 86400000;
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

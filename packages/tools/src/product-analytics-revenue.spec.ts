import { randomUUID } from "node:crypto";

import { describe, expect, test, vi } from "vitest";

import { redisClient } from "@meetploy/cache";

import {
	eventRevenue,
	readRevenueEvents,
	summarizeRevenue,
	revenueRateLimit,
} from "./product-analytics-revenue.js";

vi.mock("@meetploy/cache", () => ({
	redisClient: { eval: vi.fn().mockResolvedValue(1) },
}));
const now = new Date("2026-11-01T12:00:00.000Z");
describe("revenue totals", () => {
	test("positive amounts are purchases, negative ones refunds, currencies never summed", () => {
		const event = (amountMinor: number, currency = "USD") => ({
			eventId: randomUUID(),
			name: amountMinor < 0 ? "$refund" : "credit_purchase",
			occurredAt: now,
			receivedAt: now,
			currency,
			amountMinor,
		});
		expect(
			summarizeRevenue([
				event(1250),
				event(500),
				event(-200),
				event(300, "EUR"),
			]),
		).toEqual([
			{
				currency: "EUR",
				purchases: 1,
				refunds: 0,
				purchasesMinor: "300",
				refundsMinor: "0",
				netMinor: "300",
			},
			{
				currency: "USD",
				purchases: 2,
				refunds: 1,
				purchasesMinor: "1750",
				refundsMinor: "200",
				netMinor: "1550",
			},
		]);
	});
	test("only integer amounts with a currency count as revenue", () => {
		expect(eventRevenue({ $revenue: 1250, $currency: "USD" })).toEqual({
			amountMinor: 1250,
			currency: "USD",
		});
		for (const properties of [
			{ $revenue: 12.5, $currency: "USD" },
			{ $revenue: "1250", $currency: "USD" },
			{ $revenue: 1250 },
			{ amount_minor: 1250, currency: "usd" },
		] as Record<string, string | number>[]) {
			expect(eventRevenue(properties)).toBeNull();
		}
	});
});
describe("revenue fail-closed budgets", () => {
	test("admission control fails closed for quota and Redis outages", async () => {
		vi.mocked(redisClient.eval).mockResolvedValueOnce(121);
		await expect(revenueRateLimit("fixture", 120, now)).rejects.toMatchObject({
			status: 429,
		});
		vi.mocked(redisClient.eval).mockRejectedValueOnce(
			new Error("fixture offline"),
		);
		await expect(revenueRateLimit("fixture", 120, now)).rejects.toMatchObject({
			status: 503,
		});
	});
});
function revenueBoundaryRegressions() {
	test("invalid dates are rejected before database admission", async () => {
		await expect(
			readRevenueEvents("fixture", new Date(NaN), now, now),
		).rejects.toMatchObject({ status: 400 });
	});
}
describe(
	"revenue durability and timestamp boundaries",
	revenueBoundaryRegressions,
);

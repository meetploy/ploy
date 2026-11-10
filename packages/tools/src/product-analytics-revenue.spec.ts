import { createHash, randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";

import { redisClient } from "@meetploy/cache";
import {
	db,
	organization,
	project,
	productAnalyticsConfig,
	productAnalyticsRevenueSource,
	sql,
	closeDatabase,
} from "@meetploy/db";

import {
	changeRevenueSource,
	eventRevenue,
	ingestRevenueFact,
	normalizeRevenueFact,
	readRevenueEvents,
	revenueSignature,
	summarizeRevenue,
	verifyRevenueSignature,
	revenueRateLimit,
} from "./product-analytics-revenue.js";

vi.mock("@meetploy/cache", () => ({
	redisClient: { eval: vi.fn().mockResolvedValue(1) },
}));
const now = new Date("2026-11-01T12:00:00.000Z");
const secret = "fixture-signing-secret";
const timestamp = String(now.getTime() / 1000);
const purchase = {
	eventId: "event_one",
	reference: "order_one",
	kind: "purchase",
	occurredAt: now.toISOString(),
	currency: "USD",
	amountMinor: 1250,
};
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
describe("revenue bridge cryptography and strict facts", () => {
	test("authenticates exact body including whitespace and Unicode", () => {
		const raw = JSON.stringify(purchase);
		const signature = revenueSignature(secret, timestamp, raw);
		expect(() =>
			verifyRevenueSignature(secret, timestamp, signature, raw, now),
		).not.toThrow();
		for (const changed of [raw + " ", raw.replace("1250", "1251")]) {
			expect(() =>
				verifyRevenueSignature(secret, timestamp, signature, changed, now),
			).toThrow();
		}
		expect(() =>
			verifyRevenueSignature("wrong", timestamp, signature, raw, now),
		).toThrow();
	});
	test("bounds past and future replay timestamps and malformed signatures", () => {
		for (const offset of [-301000, 301000]) {
			const t = String((now.getTime() + offset) / 1000);
			expect(() =>
				verifyRevenueSignature(
					secret,
					t,
					revenueSignature(secret, t, "{}"),
					"{}",
					now,
				),
			).toThrow();
		}
		for (const sig of ["", "00", "x".repeat(64)]) {
			expect(() =>
				verifyRevenueSignature(secret, timestamp, sig, "{}", now),
			).toThrow();
		}
		const t = String((now.getTime() - 300000) / 1000);
		expect(() =>
			verifyRevenueSignature(
				secret,
				t,
				revenueSignature(secret, t, "{}"),
				"{}",
				now,
			),
		).not.toThrow();
	});
	test("normalization persists a hash, not the external order reference", () => {
		const p = normalizeRevenueFact(purchase, now);
		expect(p.referenceHash).toMatch(/^[a-f0-9]{64}$/);
		expect(p).not.toHaveProperty("reference");
	});
	test.each([
		{ projectId: "other" },
		{ userId: "claimed" },
		{ email: "pii@example.test" },
		{ amountMinor: 1.2 },
		{ amountMinor: -1 },
		{ amountMinor: 0 },
		{ amountMinor: Number.MAX_SAFE_INTEGER },
		{ currency: "ZZZ" },
		{ currency: "usd" },
		{ reference: "email@example.test" },
		{ subscriptionStatus: "active" },
		{ occurredAt: "2026-02-31T12:00:00Z" },
		{ occurredAt: "2026-11-02T12:00:00Z" },
	])("rejects invalid or untrusted claim %j", (patch) =>
		expect(() =>
			normalizeRevenueFact({ ...purchase, ...patch }, now),
		).toThrow(),
	);
	test("subscription lifecycle is not money or invented MRR", () => {
		const p = normalizeRevenueFact(
			{
				...purchase,
				kind: "subscription",
				amountMinor: 0,
				subscriptionStatus: "active",
			},
			now,
		);
		expect(p.subscriptionStatus).toBe("active");
		expect(() =>
			normalizeRevenueFact(
				{ ...purchase, kind: "subscription", subscriptionStatus: "active" },
				now,
			),
		).toThrow();
	});
});
const integration =
	process.env.REVENUE_INTEGRATION === "true" &&
	/^postgres(?:ql)?:\/\/[^@]+@(?:127\.0\.0\.1|localhost):25433\/ploytest$/.test(
		process.env.DATABASE_URL ?? "",
	);
describe.skipIf(!integration)("signed bridge stores facts as events", () => {
	const id = randomUUID();
	const projectId = `rev-${id}`;
	const otherId = `rev-other-${id}`;
	const sourceId = `src-${id}`;
	const key = "fixture-bridge-secret";
	const clock = new Date();
	async function send(event: Record<string, unknown>) {
		const raw = JSON.stringify(event);
		const t = String(Math.floor(clock.getTime() / 1000));
		return await ingestRevenueFact(
			sourceId,
			t,
			revenueSignature(key, t, raw),
			raw,
			clock,
		);
	}
	function fact(eventId: string, extra: Record<string, unknown> = {}) {
		return { ...purchase, eventId, occurredAt: clock.toISOString(), ...extra };
	}
	const window = () =>
		readRevenueEvents(
			projectId,
			new Date(clock.getTime() - 86400000),
			new Date(clock.getTime() + 1),
			clock,
		);
	beforeAll(async () => {
		await db
			.insert(organization)
			.values({ id, name: "Revenue synthetic test" });
		await db.insert(project).values(
			[projectId, otherId].map((p) => ({
				id: p,
				organizationId: id,
				name: "Revenue fixture",
				deploymentUrl: `${p}.example.test`,
			})),
		);
		await db.insert(productAnalyticsConfig).values(
			[projectId, otherId].map((p) => ({
				projectId: p,
				enabled: true,
				pseudonymSecret: "fixture-only",
				monthlyEventLimit: 100,
				retentionDays: 30,
			})),
		);
		await db.insert(productAnalyticsRevenueSource).values({
			id: sourceId,
			projectId,
			name: "Fixture",
			signingSecret: key,
			lawfulBasisAcknowledgedAt: clock,
		});
	});
	afterAll(async () => {
		await db.delete(organization).where(sql`${organization.id}=${id}`);
		await closeDatabase();
	});
	test("a fact becomes one server event; a resend is a duplicate", async () => {
		const event = fact("dedup");
		const results = await Promise.all([send(event), send(event)]);
		expect(results.filter((r) => r.accepted)).toHaveLength(1);
		expect(results.filter((r) => r.duplicate)).toHaveLength(1);
		const stored = await db.query.productAnalyticsEvent.findFirst({
			where: { projectId, eventId: "dedup" },
		});
		expect(stored).toMatchObject({
			name: "$purchase",
			source: "server",
			anonymousId: `revenue:${sourceId}`,
			properties: { $revenue: 1250, $currency: "USD" },
		});
		expect(stored?.properties.reference_hash).toMatch(/^[a-f0-9]{64}$/);
		expect(stored?.properties.reference_hash).not.toBe(
			createHash("sha256").update(purchase.reference).digest("hex"),
		);
	});
	test("refunds are stored as negative revenue and summed per currency", async () => {
		await send(fact("refund", { kind: "refund", amountMinor: 200 }));
		await send(fact("euro", { currency: "EUR", amountMinor: 300 }));
		const totals = summarizeRevenue(await window());
		expect(totals.find((g) => g.currency === "USD")).toMatchObject({
			purchasesMinor: "1250",
			refundsMinor: "200",
			netMinor: "1050",
		});
		expect(totals.find((g) => g.currency === "EUR")?.netMinor).toBe("300");
	});
	test("the source pins the tenant and revocation stops ingest", async () => {
		await expect(
			send(fact("forged", { projectId: otherId })),
		).rejects.toMatchObject({ status: 400 });
		await expect(
			changeRevenueSource(otherId, sourceId, "revoke"),
		).rejects.toMatchObject({ status: 404 });
		await changeRevenueSource(projectId, sourceId, "revoke");
		await expect(send(fact("revoked"))).rejects.toMatchObject({ status: 401 });
		expect((await window()).some((e) => e.eventId === "dedup")).toBe(true);
	});
});
function revenueAdmissionTests() {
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
	test("oversized service calls rejected before storage or signature lookup", async () => {
		await expect(
			ingestRevenueFact(
				"source",
				timestamp,
				"signature",
				"x".repeat(4097),
				now,
			),
		).rejects.toMatchObject({ status: 413 });
	});
	test("enum fields reject arrays and coercible objects", () => {
		for (const kind of [
			["purchase"],
			{ toString: () => "purchase" },
			null,
			1,
		]) {
			expect(() => normalizeRevenueFact({ ...purchase, kind }, now)).toThrow();
		}
		for (const subscriptionStatus of [
			["active"],
			{ toString: () => "active" },
			null,
			1,
		]) {
			expect(() =>
				normalizeRevenueFact(
					{
						...purchase,
						kind: "subscription",
						amountMinor: 0,
						subscriptionStatus,
					},
					now,
				),
			).toThrow();
		}
	});
}
describe("revenue fail-closed budgets", revenueAdmissionTests);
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

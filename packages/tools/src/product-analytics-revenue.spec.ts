import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";

import { redisClient } from "@meetploy/cache";
import {
	db,
	organization,
	project,
	productAnalyticsConfig,
	sql,
	closeDatabase,
} from "@meetploy/db";

import {
	changeRevenueSource,
	createRevenueSource,
	ingestRevenueFact,
	normalizeRevenueFact,
	processRevenueOutbox,
	readRevenueFacts,
	revenueSignature,
	summarizeRevenue,
	verifyRevenueSignature,
	cleanupRevenueFacts,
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
describe.skipIf(!integration)(
	"revenue real PostgreSQL inbox/outbox ledger",
	() => {
		const id = randomUUID();
		const projectId = `rev-${id}`;
		const otherId = `rev-other-${id}`;
		let sourceId = "";
		let key = "";
		const clock = new Date();
		async function send(
			event: Record<string, unknown>,
			source = sourceId,
			signingSecret = key,
		) {
			const raw = JSON.stringify(event);
			const t = String(Math.floor(clock.getTime() / 1000));
			return await ingestRevenueFact(
				source,
				t,
				revenueSignature(signingSecret, t, raw),
				raw,
				clock,
			);
		}
		function fact(eventId: string, extra: Record<string, unknown> = {}) {
			return {
				...purchase,
				eventId,
				occurredAt: clock.toISOString(),
				...extra,
			};
		}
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
			const source = await createRevenueSource(projectId, "Fixture", clock);
			sourceId = source.id;
			key = source.signingSecret;
		});
		afterAll(async () => {
			await db.delete(organization).where(sql`${organization.id}=${id}`);
			await closeDatabase();
		});
		test("atomic inbox/outbox, concurrent dedup and conflicting raw payload", async () => {
			const event = fact("dedup");
			const results = await Promise.all([send(event), send(event)]);
			expect(results.filter((r) => r.accepted)).toHaveLength(1);
			expect(results.filter((r) => r.duplicate)).toHaveLength(1);
			const inbox = await db.query.productAnalyticsRevenueInbox.findFirst({
				where: { sourceId, eventId: "dedup" },
			});
			expect(inbox).toBeTruthy();
			expect(
				await db.query.productAnalyticsRevenueOutbox.findFirst({
					where: { inboxId: inbox!.id },
				}),
			).toBeTruthy();
			await expect(send({ ...event, amountMinor: 1251 })).rejects.toMatchObject(
				{ status: 409 },
			);
			await processRevenueOutbox(100, clock);
			await processRevenueOutbox(100, clock);
			expect(
				await db.query.productAnalyticsRevenueFact.findMany({
					where: { sourceId, eventId: "dedup" },
				}),
			).toHaveLength(1);
		});
		test("refund before purchase is retained as event-time ledger, currencies never summed", async () => {
			await send(
				fact("refund_first", {
					kind: "refund",
					amountMinor: 200,
					reference: "late_order",
					occurredAt: new Date(clock.getTime() - 1000).toISOString(),
				}),
			);
			await processRevenueOutbox(100, clock);
			await send(
				fact("late_purchase", {
					amountMinor: 500,
					reference: "late_order",
					occurredAt: new Date(clock.getTime() - 2000).toISOString(),
				}),
			);
			await send(fact("euro", { currency: "EUR", amountMinor: 300 }));
			await send(
				fact("sub_cancel", {
					kind: "subscription",
					amountMinor: 0,
					subscriptionStatus: "canceled",
					reference: "sub",
					occurredAt: clock.toISOString(),
				}),
			);
			await send(
				fact("sub_active_old", {
					kind: "subscription",
					amountMinor: 0,
					subscriptionStatus: "active",
					reference: "sub",
					occurredAt: new Date(clock.getTime() - 3000).toISOString(),
				}),
			);
			await processRevenueOutbox(100, clock);
			const facts = await readRevenueFacts(
				projectId,
				new Date(clock.getTime() - 86400000),
				new Date(clock.getTime() + 1),
				clock,
			);
			const totals = summarizeRevenue(facts);
			expect(totals.find((g) => g.currency === "USD")).toMatchObject({
				purchasesMinor: "1750",
				refundsMinor: "200",
				netMinor: "1550",
				subscriptionEvents: 2,
				mrrMinor: null,
			});
			expect(totals.find((g) => g.currency === "EUR")?.netMinor).toBe("300");
		});
		test("source pins tenant, rejects project claims, and encrypts secrets at rest", async () => {
			await expect(
				send(fact("forged", { projectId: otherId })),
			).rejects.toMatchObject({ status: 400 });
			await expect(
				changeRevenueSource(otherId, sourceId, "rotate"),
			).rejects.toMatchObject({ status: 404 });
			expect(
				await readRevenueFacts(
					otherId,
					new Date(clock.getTime() - 86400000),
					new Date(clock.getTime() + 1),
					clock,
				),
			).toEqual([]);
			const stored = await db.execute<{ signing_secret: string }>(
				sql`SELECT signing_secret FROM product_analytics_revenue_source WHERE id=${sourceId}`,
			);
			expect(stored.rows[0].signing_secret).toMatch(/^ploy:v1:/);
			expect(stored.rows[0].signing_secret).not.toBe(key);
		});
		test("quota exhaustion rolls back inbox and outbox together", async () => {
			await db
				.update(productAnalyticsConfig)
				.set({ monthlyEventLimit: 1 })
				.where(sql`${productAnalyticsConfig.projectId}=${projectId}`);
			await expect(send(fact("over_budget"))).rejects.toMatchObject({
				status: 429,
			});
			expect(
				await db.query.productAnalyticsRevenueInbox.findFirst({
					where: { sourceId, eventId: "over_budget" },
				}),
			).toBeUndefined();
			await db
				.update(productAnalyticsConfig)
				.set({ monthlyEventLimit: 100 })
				.where(sql`${productAnalyticsConfig.projectId}=${projectId}`);
		});
		test("rotation rejects old signatures; revocation preserves committed facts", async () => {
			const rotated = await changeRevenueSource(projectId, sourceId, "rotate");
			await expect(send(fact("old_secret"))).rejects.toMatchObject({
				status: 401,
			});
			key = rotated.signingSecret!;
			await send(fact("new_secret"));
			await processRevenueOutbox(100, clock);
			await changeRevenueSource(projectId, sourceId, "revoke");
			await expect(send(fact("revoked"))).rejects.toMatchObject({
				status: 401,
			});
			expect(
				await db.query.productAnalyticsRevenueFact.findFirst({
					where: { sourceId, eventId: "new_secret" },
				}),
			).toBeTruthy();
		});
		test("bounded cleanup and current retention suppress and purge old money", async () => {
			const s = await createRevenueSource(projectId, "Retention", clock);
			await send(
				fact("old", {
					occurredAt: new Date(clock.getTime() - 2 * 86400000).toISOString(),
				}),
				s.id,
				s.signingSecret,
			);
			await processRevenueOutbox(100, clock);
			await db
				.update(productAnalyticsConfig)
				.set({ retentionDays: 1 })
				.where(sql`${productAnalyticsConfig.projectId}=${projectId}`);
			const events = await readRevenueFacts(
				projectId,
				new Date(clock.getTime() - 3 * 86400000),
				new Date(clock.getTime() + 1),
				clock,
			);
			expect(events.some((e) => e.eventId === "old")).toBe(false);
			await cleanupRevenueFacts(1, clock);
			expect(
				await db.query.productAnalyticsRevenueInbox.findFirst({
					where: { sourceId: s.id, eventId: "old" },
				}),
			).toBeUndefined();
			expect(
				await db.query.productAnalyticsRevenueFact.findFirst({
					where: { sourceId: s.id, eventId: "old" },
				}),
			).toBeUndefined();
		});
	},
);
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
			readRevenueFacts("fixture", new Date(NaN), now, now),
		).rejects.toMatchObject({ status: 400 });
	});
}
describe(
	"revenue durability and timestamp boundaries",
	revenueBoundaryRegressions,
);

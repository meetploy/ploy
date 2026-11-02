import { createHash, createHmac, randomUUID } from "node:crypto";

import { describe, expect, test, vi } from "vitest";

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
	processRevenueOutbox,
	revenueSignature,
} from "./product-analytics-revenue.js";

vi.mock("@meetploy/cache", () => ({
	redisClient: { eval: vi.fn().mockResolvedValue(1) },
}));
const integration =
	process.env.REVENUE_INTEGRATION === "true" &&
	/^postgres(?:ql)?:\/\/[^@]+@(?:127\.0\.0\.1|localhost):25433\/ploytest$/.test(
		process.env.DATABASE_URL ?? "",
	);
function privacyTests() {
	test("references are keyed, domain/project/source separated, stable across signing rotation, and never stored as raw SHA", async () => {
		const orgId = randomUUID();
		const projects = [`rev-privacy-a-${orgId}`, `rev-privacy-b-${orgId}`];
		const now = new Date();
		const pseudonymSecret = "synthetic-shared-key-for-scope-test";
		const reference = "guessable_order_123";
		await db
			.insert(organization)
			.values({ id: orgId, name: "Revenue privacy fixture" });
		try {
			await db.insert(project).values(
				projects.map((id) => ({
					id,
					organizationId: orgId,
					name: "Privacy",
					deploymentUrl: `${id}.example.test`,
				})),
			);
			await db.insert(productAnalyticsConfig).values(
				projects.map((projectId) => ({
					projectId,
					enabled: true,
					pseudonymSecret,
					retentionDays: 30,
				})),
			);
			const first = await createRevenueSource(projects[0], "First", now);
			const second = await createRevenueSource(projects[0], "Second", now);
			const other = await createRevenueSource(projects[1], "Other", now);
			const rawHash = createHash("sha256").update(reference).digest("hex");
			const timestamp = String(Math.floor(now.getTime() / 1000));
			async function send(sourceId: string, key: string, eventId: string) {
				const raw = JSON.stringify({
					eventId,
					reference,
					kind: "subscription",
					subscriptionStatus: "active",
					currency: "USD",
					amountMinor: 0,
					occurredAt: now.toISOString(),
				});
				await ingestRevenueFact(
					sourceId,
					timestamp,
					revenueSignature(key, timestamp, raw),
					raw,
					now,
				);
				const inbox = await db.query.productAnalyticsRevenueInbox.findFirst({
					where: { sourceId, eventId },
				});
				expect(inbox).toBeTruthy();
				expect(inbox!.payload.referenceHash).not.toBe(rawHash);
				expect(inbox!.payload).not.toHaveProperty("reference");
				return inbox!.payload.referenceHash;
			}
			const firstHash = await send(first.id, first.signingSecret, "first");
			const rotated = await changeRevenueSource(
				projects[0],
				first.id,
				"rotate",
			);
			const afterRotation = await send(
				first.id,
				rotated.signingSecret!,
				"after_rotation",
			);
			const secondHash = await send(second.id, second.signingSecret, "second");
			const otherHash = await send(other.id, other.signingSecret, "other");
			expect(afterRotation).toBe(firstHash);
			expect(new Set([firstHash, secondHash, otherHash]).size).toBe(3);
			const expected = createHmac("sha256", pseudonymSecret)
				.update(
					JSON.stringify([
						"product-analytics-revenue-reference:v1",
						projects[0],
						first.id,
						rawHash,
					]),
				)
				.digest("hex");
			expect(firstHash).toBe(expected);
			await processRevenueOutbox(100, now);
			const facts = await db.query.productAnalyticsRevenueFact.findMany({
				where: { projectId: projects[0] },
			});
			expect(facts).toHaveLength(3);
			expect(
				facts
					.filter((f) => f.sourceId === first.id)
					.every((f) => f.referenceHash === firstHash),
			).toBe(true);
			expect(facts.every((f) => f.referenceHash !== rawHash)).toBe(true);
		} finally {
			await db.delete(organization).where(sql`${organization.id}=${orgId}`);
			await closeDatabase();
		}
	});
}
describe.skipIf(!integration)("revenue reference privacy", privacyTests);

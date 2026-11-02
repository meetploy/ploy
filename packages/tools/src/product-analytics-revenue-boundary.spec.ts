import { randomUUID } from "node:crypto";

import { describe, expect, test, vi } from "vitest";

import { redisClient } from "@meetploy/cache";
import {
	db,
	organization,
	project,
	productAnalyticsConfig,
	productAnalyticsRevenueOutbox,
	sql,
	closeDatabase,
} from "@meetploy/db";

import {
	createRevenueSource,
	ingestRevenueFact,
	processRevenueOutbox,
	readRevenueFacts,
	revenueSignature,
	cleanupRevenueFacts,
} from "./product-analytics-revenue.js";

vi.mock("@meetploy/cache", () => ({
	redisClient: { eval: vi.fn().mockResolvedValue(1) },
}));
const integration =
	process.env.REVENUE_INTEGRATION === "true" &&
	/^postgres(?:ql)?:\/\/[^@]+@(?:127\.0\.0\.1|localhost):25433\/ploytest$/.test(
		process.env.DATABASE_URL ?? "",
	);
function boundaryTests() {
	test("retry projection deduplicates; cleanup preserves future expiry; query dates snapshot before awaits", async () => {
		const orgId = randomUUID();
		const projectId = `rev-boundary-${orgId}`;
		const clock = new Date();
		await db
			.insert(organization)
			.values({ id: orgId, name: "Revenue boundary fixture" });
		try {
			await db.insert(project).values({
				id: projectId,
				organizationId: orgId,
				name: "Boundary",
				deploymentUrl: `${projectId}.example.test`,
			});
			await db.insert(productAnalyticsConfig).values({
				projectId,
				enabled: true,
				pseudonymSecret: "fixture",
				retentionDays: 1,
			});
			const source = await createRevenueSource(projectId, "Boundary", clock);
			const raw = JSON.stringify({
				eventId: "boundary",
				reference: "opaque",
				kind: "purchase",
				currency: "USD",
				amountMinor: 123,
				occurredAt: new Date(clock.getTime() - 86400000 + 1).toISOString(),
			});
			const timestamp = String(Math.floor(clock.getTime() / 1000));
			await ingestRevenueFact(
				source.id,
				timestamp,
				revenueSignature(source.signingSecret, timestamp, raw),
				raw,
				clock,
			);
			const inbox = await db.query.productAnalyticsRevenueInbox.findFirst({
				where: { sourceId: source.id, eventId: "boundary" },
			});
			await processRevenueOutbox(100, clock);
			await db
				.insert(productAnalyticsRevenueOutbox)
				.values({ inboxId: inbox!.id });
			await processRevenueOutbox(100, clock);
			expect(
				await db.query.productAnalyticsRevenueFact.findMany({
					where: { sourceId: source.id },
				}),
			).toHaveLength(1);
			await cleanupRevenueFacts(1000, clock);
			expect(
				await db.query.productAnalyticsRevenueInbox.findFirst({
					where: { id: inbox!.id },
				}),
			).toBeTruthy();
			expect(
				await db.query.productAnalyticsRevenueFact.findFirst({
					where: { sourceId: source.id, eventId: "boundary" },
				}),
			).toBeTruthy();
			const start = new Date(clock.getTime() - 86400000);
			const end = new Date(clock.getTime() + 1);
			const mutableNow = new Date(clock);
			vi.mocked(redisClient.eval).mockImplementationOnce(async () => {
				start.setTime(0);
				end.setTime(0);
				mutableNow.setTime(0);
				return 1;
			});
			expect(
				await readRevenueFacts(projectId, start, end, mutableNow),
			).toHaveLength(1);
			await cleanupRevenueFacts(1000, new Date(clock.getTime() + 1));
			expect(
				await db.query.productAnalyticsRevenueInbox.findFirst({
					where: { id: inbox!.id },
				}),
			).toBeUndefined();
			expect(
				await db.query.productAnalyticsRevenueFact.findFirst({
					where: { sourceId: source.id, eventId: "boundary" },
				}),
			).toBeUndefined();
		} finally {
			await db.delete(organization).where(sql`${organization.id}=${orgId}`);
			await closeDatabase();
		}
	});
}
describe.skipIf(!integration)(
	"revenue real PostgreSQL boundary regressions",
	boundaryTests,
);

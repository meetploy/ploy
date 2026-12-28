import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
	db,
	productAnalyticsBudget,
	productAnalyticsConfig,
	productAnalyticsDeletedEvent,
	productAnalyticsEvent,
	sql,
	tables,
} from "@meetploy/db";

import {
	analyticsCleanupLimit,
	cleanupExpiredProductAnalytics,
} from "./product-analytics-maintenance.js";

const projectId = `analytics-retention-${randomUUID()}`;
const organizationId = `analytics-retention-${randomUUID()}`;
const now = new Date("2026-01-10T00:00:00Z");

export const cleanupLimitTests = describe("analytics cleanup bounds", () => {
	it("rejects invalid limits and caps work per statement", () => {
		for (const limit of [NaN, Infinity, -1, 0]) {
			expect(() => analyticsCleanupLimit(limit)).toThrow(RangeError);
		}
		expect(analyticsCleanupLimit(20001)).toBe(10000);
		expect(analyticsCleanupLimit(1.8)).toBe(1);
	});
});

export const cleanupStorageTests =
	describe("analytics retention storage", () => {
		beforeAll(async () => {
			await db
				.insert(tables.organization)
				.values({ id: organizationId, name: "Synthetic analytics retention" });
			await db.insert(tables.project).values({
				id: projectId,
				organizationId,
				name: "Synthetic analytics retention",
				deploymentUrl: `${projectId}.example.test`,
			});
			await db.insert(productAnalyticsConfig).values({
				projectId,
				pseudonymSecret: "synthetic-test-pseudonym-secret",
			});
		});
		afterAll(async () => {
			await db
				.delete(tables.organization)
				.where(sql`${tables.organization.id} = ${organizationId}`);
		});
		it("encrypts project pseudonym secrets at rest without changing HMAC inputs", async () => {
			const stored = await db.execute(
				sql`SELECT pseudonym_secret AS value FROM ${productAnalyticsConfig} WHERE project_id = ${projectId}`,
			);
			expect(stored.rows[0]?.value).toMatch(/^ploy:v1:/);
			expect(
				(
					await db.query.productAnalyticsConfig.findFirst({
						where: { projectId },
					})
				)?.pseudonymSecret,
			).toBe("synthetic-test-pseudonym-secret");
		});
		it("deletes expired rows in bounded batches while keeping unexpired data", async () => {
			await db.insert(productAnalyticsEvent).values(
				["expired-a", "expired-b", "kept"].map((eventId) => ({
					projectId,
					eventId,
					name: "synthetic.event",
					version: 1,
					occurredAt: now,
					expiresAt: new Date(now.getTime() + (eventId === "kept" ? 1 : 0)),
					anonymousId: "synthetic-actor",
					source: "server" as const,
					properties: {},
					dimensions: {},
				})),
			);
			expect(await cleanupExpiredProductAnalytics(1, now)).toBe(1);
			expect(
				(
					await db.query.productAnalyticsEvent.findMany({
						where: { projectId },
					})
				).length,
			).toBe(2);
			expect(await cleanupExpiredProductAnalytics(10, now)).toBe(1);
			expect(
				(
					await db.query.productAnalyticsEvent.findMany({
						where: { projectId },
					})
				).map((event) => event.eventId),
			).toEqual(["kept"]);
		});
		it("reports rows left in any table, not only events", async () => {
			await db.insert(productAnalyticsDeletedEvent).values(
				["gone-a", "gone-b"].map((eventId) => ({
					projectId,
					scope: "product" as const,
					eventId,
					expiresAt: now,
				})),
			);
			expect(await cleanupExpiredProductAnalytics(1, now)).toBe(1);
			expect(await cleanupExpiredProductAnalytics(1, now)).toBe(1);
			expect(await cleanupExpiredProductAnalytics(1, now)).toBe(0);
		});
		it("preserves the monthly budget when analytics is deleted and recreated", async () => {
			await db
				.insert(productAnalyticsBudget)
				.values({ projectId, month: "2026-01", events: 10000 });
			await db
				.delete(productAnalyticsConfig)
				.where(sql`${productAnalyticsConfig.projectId} = ${projectId}`);
			expect(
				(
					await db.query.productAnalyticsBudget.findFirst({
						where: { projectId, month: "2026-01" },
					})
				)?.events,
			).toBe(10000);
			await db.insert(productAnalyticsConfig).values({
				projectId,
				pseudonymSecret: "synthetic-new-pseudonym-secret",
			});
			expect(
				(
					await db.query.productAnalyticsBudget.findFirst({
						where: { projectId, month: "2026-01" },
					})
				)?.events,
			).toBe(10000);
		});
	});

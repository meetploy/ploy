import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { redisClient, streamsRedisClient } from "@meetploy/cache";
import {
	closeDatabase,
	db,
	organization,
	productAnalyticsRevenueSource,
	project,
	sql,
} from "@meetploy/db";

import { analyticsJourney, analyticsPeople } from "./analytics-identity.js";
import {
	deleteAnalyticsEvents,
	listAnalyticsDeletions,
} from "./product-analytics-deletion.js";
import { cleanupExpiredProductAnalytics } from "./product-analytics-maintenance.js";
import {
	ingestRevenueFact,
	readRevenueEvents,
	revenueSignature,
	summarizeRevenue,
} from "./product-analytics-revenue.js";
import {
	createAnalyticsKey,
	ingestProductAnalytics,
	readAnalyticsEvents,
	saveAnalyticsConfig,
} from "./product-analytics.js";

import type { AnalyticsConfigRequest } from "./product-analytics-validation.js";

const organizationId = `analytics-deletion-${randomUUID()}`;
const [eventsProject, identityProject, bulkProject, revenueProject] = [
	"events",
	"identity",
	"bulk",
	"revenue",
].map((name) => `deletion-${name}-${randomUUID()}`) as [
	string,
	string,
	string,
	string,
];
const projectIds = [
	eventsProject,
	identityProject,
	bulkProject,
	revenueProject,
];
const serverKeys = new Map<string, string>();
const owner = "synthetic-owner";
const config: AnalyticsConfigRequest = {
	enabled: true,
	identifiedUsersEnabled: true,
	allowedOrigins: ["https://deletion.example.test"],
	eventSchemas: [
		{
			name: "checkout.completed",
			version: 1,
			properties: { plan: { type: "string" as const } },
		},
		{ name: "page.viewed", version: 1, properties: {} },
	],
	monthlyEventLimit: 50000,
	retentionDays: 30,
};
function event(
	anonymousId: string,
	name: "checkout.completed" | "page.viewed" | "$identify",
	options: { id?: string; identity?: { distinctId: string }; at?: Date } = {},
) {
	return {
		id: options.id ?? randomUUID(),
		name,
		version: 1,
		timestamp: (options.at ?? new Date(Date.now() - 60000)).toISOString(),
		anonymousId,
		...(options.identity ? { identity: options.identity } : {}),
		...(name === "checkout.completed"
			? { properties: { plan: "starter" } }
			: {}),
	};
}
function ingest(projectId: string, events: object[]) {
	return ingestProductAnalytics(serverKeys.get(projectId) ?? "", undefined, {
		version: 1,
		consent: true,
		events,
	});
}
function window() {
	const end = new Date(Date.now() + 1000);
	return {
		start: new Date(end.getTime() - 86400000).toISOString(),
		end: end.toISOString(),
	};
}
async function stored(projectId: string) {
	const { start, end } = window();
	return await readAnalyticsEvents(projectId, new Date(start), new Date(end));
}
async function budget(projectId: string) {
	const row = await db.query.productAnalyticsBudget.findFirst({
		where: { projectId, month: new Date().toISOString().slice(0, 7) },
	});
	return row?.events ?? 0;
}

beforeAll(async () => {
	const database = new URL(process.env.DATABASE_URL ?? "postgres://invalid/");
	if (
		!["localhost", "127.0.0.1", "[::1]"].includes(database.hostname) ||
		!database.pathname.endsWith("test")
	) {
		throw new Error(
			"Analytics deletion integration tests require an explicit local test database",
		);
	}
	await db
		.insert(organization)
		.values({ id: organizationId, name: "Synthetic analytics deletion" });
	for (const id of projectIds) {
		await db.insert(project).values({
			id,
			name: "Synthetic deletion project",
			organizationId,
			deploymentUrl: `${id}.example.test`,
		});
		await saveAnalyticsConfig(id, config);
		serverKeys.set(
			id,
			(await createAnalyticsKey(id, "server", "Synthetic server")).key,
		);
	}
});

afterAll(async () => {
	await db
		.delete(organization)
		.where(sql`${organization.id} = ${organizationId}`);
	for (const id of projectIds) {
		const keys = await redisClient.keys(`product-analytics:*${id}*`);
		if (keys.length) {
			await redisClient.del(...keys);
		}
	}
	await Promise.all([
		redisClient.quit(),
		streamsRedisClient.quit(),
		closeDatabase(),
	]);
});

describe("deleting one product event", () => {
	test("removes it from every report, records an audit entry, and ignores a resend", async () => {
		const kept = event("visitor-kept", "checkout.completed");
		const removed = event("visitor-removed", "checkout.completed");
		expect(await ingest(eventsProject, [kept, removed])).toEqual({
			accepted: 2,
			duplicates: 0,
		});
		const used = await budget(eventsProject);
		const before = await stored(eventsProject);
		expect(new Set(before.map((e) => e.anonymousId)).size).toBe(2);

		expect(
			await deleteAnalyticsEvents(eventsProject, owner, {
				eventId: removed.id,
			}),
		).toEqual({ deleted: 1, deletedPeople: 0 });

		const after = await stored(eventsProject);
		expect(after.map((e) => e.eventId)).toEqual([kept.id]);
		expect(new Set(after.map((e) => e.anonymousId)).size).toBe(1);

		expect(await ingest(eventsProject, [removed])).toEqual({
			accepted: 0,
			duplicates: 1,
		});
		expect(await ingest(eventsProject, [kept, removed])).toEqual({
			accepted: 0,
			duplicates: 2,
		});
		expect((await stored(eventsProject)).map((e) => e.eventId)).toEqual([
			kept.id,
		]);
		expect(await budget(eventsProject)).toBe(used);

		const [audit] = await listAnalyticsDeletions(eventsProject);
		expect(audit).toMatchObject({
			userId: owner,
			kind: "event",
			filter: { eventId: removed.id },
			deleted: 1,
		});
		expect(JSON.stringify(audit)).not.toContain("starter");
	});

	test("an unknown or already deleted ID is a 404 and records nothing", async () => {
		const audits = (await listAnalyticsDeletions(eventsProject)).length;
		await expect(
			deleteAnalyticsEvents(eventsProject, owner, { eventId: randomUUID() }),
		).rejects.toMatchObject({ status: 404 });
		expect(await listAnalyticsDeletions(eventsProject)).toHaveLength(audits);
	});

	test("tombstones expire with the event they replaced", async () => {
		const removed = event("visitor-expiring", "page.viewed");
		await ingest(eventsProject, [removed]);
		await deleteAnalyticsEvents(eventsProject, owner, { eventId: removed.id });
		const tombstone = await db.query.productAnalyticsDeletedEvent.findFirst({
			where: { projectId: eventsProject, eventId: removed.id },
		});
		expect(tombstone?.scope).toBe("product");
		expect(tombstone?.expiresAt.getTime()).toBe(
			new Date(removed.timestamp).getTime() + 30 * 86400000,
		);
		await cleanupExpiredProductAnalytics(
			1000,
			new Date(Date.now() + 31 * 86400000),
		);
		expect(
			await db.query.productAnalyticsDeletedEvent.findFirst({
				where: { projectId: eventsProject, eventId: removed.id },
			}),
		).toBeUndefined();
	});
});

describe("identity links follow the remaining events", () => {
	test("a person disappears once their contexts have no events left", async () => {
		const gone = { distinctId: "synthetic-user-gone" };
		const stays = { distinctId: "synthetic-user-stays" };
		const goneEvents = [
			event("ctx-gone", "$identify", { identity: gone }),
			event("ctx-gone", "checkout.completed", { identity: gone }),
		];
		const staysIdentify = event("ctx-stays", "$identify", { identity: stays });
		const staysCheckout = event("ctx-stays", "checkout.completed", {
			identity: stays,
		});
		await ingest(identityProject, [
			...goneEvents,
			staysIdentify,
			staysCheckout,
		]);
		const people = async () =>
			(
				await analyticsPeople(identityProject, { offset: 0, limit: 100 })
			).people.map((person) => person.distinctId);
		expect((await people()).sort()).toEqual([
			"synthetic-user-gone",
			"synthetic-user-stays",
		]);
		const goneId =
			(
				await analyticsPeople(identityProject, {
					offset: 0,
					limit: 10,
					search: gone.distinctId,
				})
			).people[0]?.id ?? "";

		await deleteAnalyticsEvents(identityProject, owner, {
			eventId: goneEvents[0].id,
		});
		expect(
			await deleteAnalyticsEvents(identityProject, owner, {
				eventId: goneEvents[1].id,
			}),
		).toEqual({ deleted: 1, deletedPeople: 1 });
		expect(
			await deleteAnalyticsEvents(identityProject, owner, {
				eventId: staysIdentify.id,
			}),
		).toEqual({ deleted: 1, deletedPeople: 0 });

		expect(await people()).toEqual(["synthetic-user-stays"]);
		await expect(
			analyticsJourney(identityProject, {
				personId: goneId,
				offset: 0,
				limit: 50,
			}),
		).rejects.toMatchObject({ status: 404 });
		const remaining = await stored(identityProject);
		expect(remaining.map((e) => e.eventId)).toEqual([staysCheckout.id]);
		expect(remaining[0]?.personId).not.toBeNull();

		expect(await ingest(identityProject, goneEvents)).toEqual({
			accepted: 0,
			duplicates: 2,
		});
		expect(await people()).toEqual(["synthetic-user-stays"]);
	});
});

describe("orphaned aliases", () => {
	test("a person goes once no alias has events, even if an older context expired first", async () => {
		const user = { distinctId: "synthetic-user-two-contexts" };
		const expired = event("ctx-expired", "$identify", { identity: user });
		const current = event("ctx-current", "$identify", { identity: user });
		await ingest(identityProject, [expired, current]);
		// Simulate retention having removed ctx-expired's events before its alias.
		await db.execute(
			sql`DELETE FROM product_analytics_event WHERE project_id = ${identityProject} AND event_id = ${expired.id}`,
		);
		expect(
			await deleteAnalyticsEvents(identityProject, owner, {
				eventId: current.id,
			}),
		).toEqual({ deleted: 1, deletedPeople: 1 });
		const left = await analyticsPeople(identityProject, {
			offset: 0,
			limit: 10,
			search: user.distinctId,
		});
		expect(left.people).toEqual([]);
		expect(
			await db.query.productAnalyticsAlias.findMany({
				where: {
					projectId: identityProject,
					anonymousHash: { in: ["ctx-expired", "ctx-current"] },
				},
			}),
		).toEqual([]);
	});
});

describe("bulk deletion by filter", () => {
	test("deletes exactly the confirmed count of matching events", async () => {
		const views = [
			event("bulk-a", "page.viewed"),
			event("bulk-b", "page.viewed"),
		];
		const checkout = event("bulk-a", "checkout.completed");
		const old = event("bulk-a", "page.viewed", {
			at: new Date(Date.now() - 20 * 3600000),
		});
		await ingest(bulkProject, [...views, checkout, old]);
		const range = {
			start: new Date(Date.now() - 3600000).toISOString(),
			end: new Date(Date.now() + 1000).toISOString(),
		};
		await expect(
			deleteAnalyticsEvents(bulkProject, owner, {
				...range,
				name: "page.viewed",
				expectedCount: 3,
			}),
		).rejects.toMatchObject({ status: 409 });
		expect(await stored(bulkProject)).toHaveLength(4);

		expect(
			await deleteAnalyticsEvents(bulkProject, owner, {
				...range,
				name: "page.viewed",
				expectedCount: 2,
			}),
		).toEqual({ deleted: 2, deletedPeople: 0 });
		expect((await stored(bulkProject)).map((e) => e.eventId).sort()).toEqual(
			[checkout.id, old.id].sort(),
		);
		expect(await ingest(bulkProject, views)).toEqual({
			accepted: 0,
			duplicates: 2,
		});
		const [audit] = await listAnalyticsDeletions(bulkProject);
		expect(audit).toMatchObject({
			kind: "event",
			deleted: 2,
			filter: { ...range, name: "page.viewed" },
		});
		await expect(
			deleteAnalyticsEvents(bulkProject, owner, {
				start: new Date(Date.now() - 40 * 86400000).toISOString(),
				end: new Date().toISOString(),
				expectedCount: 1,
			}),
		).rejects.toMatchObject({ status: 400 });
	});
});

describe("deleting revenue events", () => {
	const totals = async () => {
		const { start, end } = window();
		return summarizeRevenue(
			await readRevenueEvents(revenueProject, new Date(start), new Date(end)),
		);
	};
	test("removes the event from totals and ignores a resend", async () => {
		const purchase = (amountMinor: number) => ({
			...event(`revenue-${randomUUID()}`, "checkout.completed"),
			revenue: { amountMinor, currency: "EUR" },
		});
		const kept = purchase(1000);
		const removed = purchase(2500);
		const refund = {
			...event(kept.anonymousId, "checkout.completed"),
			name: "$refund",
			properties: {},
			revenue: { amountMinor: -400, currency: "EUR" },
		};
		expect(await ingest(revenueProject, [kept, removed, refund])).toEqual({
			accepted: 3,
			duplicates: 0,
		});
		expect((await totals())[0]).toMatchObject({
			purchases: 2,
			refunds: 1,
			netMinor: "3100",
		});
		expect(
			await deleteAnalyticsEvents(revenueProject, owner, {
				eventId: removed.id,
				revenue: true,
			}),
		).toEqual({ deleted: 1, deletedPeople: 0 });
		expect((await totals())[0]).toMatchObject({
			purchases: 1,
			netMinor: "600",
		});
		expect(await ingest(revenueProject, [removed])).toEqual({
			accepted: 0,
			duplicates: 1,
		});
		const { start, end } = window();
		expect(
			await deleteAnalyticsEvents(revenueProject, owner, {
				start,
				end,
				currency: "EUR",
				expectedCount: 2,
				revenue: true,
			}),
		).toMatchObject({ deleted: 2 });
		expect(await totals()).toEqual([]);
		const audits = await listAnalyticsDeletions(revenueProject);
		expect(audits.map((a) => [a.kind, a.deleted])).toEqual([
			["revenue", 2],
			["revenue", 1],
		]);
		expect(JSON.stringify(audits)).not.toContain("2500");
	});
	test("a deleted signed bridge fact stays deleted for the bridge's 30-day window", async () => {
		const sourceId = `deletion-source-${randomUUID()}`;
		const secret = "synthetic-bridge-secret";
		await db.insert(productAnalyticsRevenueSource).values({
			id: sourceId,
			projectId: revenueProject,
			name: "Synthetic",
			signingSecret: secret,
			lawfulBasisAcknowledgedAt: new Date(),
		});
		const occurredAt = new Date(Date.now() - 60000).toISOString();
		const send = () => {
			const raw = JSON.stringify({
				eventId: "fact_short",
				kind: "purchase",
				occurredAt,
				currency: "EUR",
				amountMinor: 700,
				reference: "ref_fact_short",
			});
			const timestamp = String(Math.floor(Date.now() / 1000));
			return ingestRevenueFact(
				sourceId,
				timestamp,
				revenueSignature(secret, timestamp, raw),
				raw,
			);
		};
		await saveAnalyticsConfig(revenueProject, { ...config, retentionDays: 1 });
		expect(await send()).toEqual({ accepted: true, duplicate: false });
		expect((await totals())[0]).toMatchObject({ netMinor: "700" });
		await deleteAnalyticsEvents(revenueProject, owner, {
			eventId: "fact_short",
			revenue: true,
		});
		await cleanupExpiredProductAnalytics(
			1000,
			new Date(Date.now() + 2 * 86400000),
		);
		const tombstone = await db.query.productAnalyticsDeletedEvent.findFirst({
			where: { projectId: revenueProject, eventId: "fact_short" },
		});
		expect(tombstone?.expiresAt.getTime()).toBeGreaterThanOrEqual(
			new Date(occurredAt).getTime() + 30 * 86400000,
		);
		await saveAnalyticsConfig(revenueProject, config);
		expect(await send()).toEqual({ accepted: false, duplicate: true });
	});
});

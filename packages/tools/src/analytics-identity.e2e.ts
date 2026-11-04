import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { redisClient, streamsRedisClient } from "@meetploy/cache";
import {
	closeDatabase,
	db,
	deployment,
	organization,
	productAnalyticsAlias,
	productAnalyticsPerson,
	project,
	requestLog,
	sql,
} from "@meetploy/db";

import {
	analyticsJourney,
	analyticsPeople,
	analyticsVisits,
	eraseAnalyticsIdentityData,
	eraseAnalyticsPerson,
	identityLookup,
	recordAnalyticsRequestLink,
	recordAnalyticsWebLink,
} from "./analytics-identity.js";
import { cleanupExpiredProductAnalytics } from "./product-analytics-maintenance.js";
import {
	createAnalyticsKey,
	ingestProductAnalytics,
	readAnalyticsEvents,
	saveAnalyticsConfig,
} from "./product-analytics.js";
import {
	deleteWebAnalyticsData,
	ingestWebAnalyticsBeacon,
	saveWebAnalyticsSite,
} from "./web-analytics.js";

const organizationId = `analytics-identity-${randomUUID()}`;
const [projectA, projectB, projectOff] = ["a", "b", "off"].map(
	(name) => `identity-${name}-${randomUUID()}`,
) as [string, string, string];
const projectIds = [projectA, projectB, projectOff];
const deployments = new Map<string, string>();
const siteTokens = new Map<string, string>();
const keys = new Map<string, { browser: string; server: string }>();
const origin = "https://identity.example.test";
const UA =
	"Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15";
const baseConfig = {
	enabled: true,
	allowedOrigins: [origin],
	eventSchemas: [
		{
			name: "checkout.completed",
			version: 1,
			properties: { plan: { type: "string" as const } },
		},
	],
	monthlyEventLimit: 50000,
	retentionDays: 30,
};
const flags = { identifiedUsersEnabled: true, correlationEnabled: true };

interface Identity {
	distinctId: string;
	email?: string;
	organizationId?: string;
}
function event(
	anonymousId: string,
	options: { id?: string; name?: string; identity?: Identity; at?: Date } = {},
) {
	const name = options.name ?? "checkout.completed";
	return {
		id: options.id ?? randomUUID(),
		name,
		version: 1,
		timestamp: (options.at ?? new Date(Date.now() - 1000)).toISOString(),
		anonymousId,
		...(options.identity ? { identity: options.identity } : {}),
		...(name === "checkout.completed"
			? { properties: { plan: "starter" } }
			: {}),
	};
}
function ingest(
	projectId: string,
	kind: "browser" | "server",
	events: ReturnType<typeof event>[],
) {
	const key = keys.get(projectId)?.[kind];
	if (!key) {
		throw new Error("missing key");
	}
	return ingestProductAnalytics(key, kind === "browser" ? origin : undefined, {
		version: 1,
		consent: true,
		events,
	});
}
function identify(
	projectId: string,
	kind: "browser" | "server",
	anonymousId: string,
	identity: Identity,
	id?: string,
) {
	return ingest(projectId, kind, [
		event(anonymousId, { name: "$identify", identity, id }),
	]);
}
async function people(projectId: string, query: Record<string, string> = {}) {
	return (await analyticsPeople(projectId, { offset: 0, limit: 100, ...query }))
		.people;
}
function personIdFor(projectId: string, distinctId: string) {
	return people(projectId, { search: distinctId }).then(
		(rows) => rows[0]?.id ?? "",
	);
}
function pageview(projectId: string, contextId?: string, nav = "load") {
	const id = randomUUID();
	return ingestWebAnalyticsBeacon(redisClient, {
		projectId,
		deploymentId: deployments.get(projectId) ?? "",
		host: "identity.example.test",
		clientIp: "198.51.100.7",
		userAgent: UA,
		beacon: {
			v: 1,
			site: siteTokens.get(projectId),
			id,
			path: "/pricing",
			nav,
			...(contextId ? { contextId } : {}),
		},
	}).then((outcome) => ({ id, outcome }));
}
async function request(projectId: string, statusCode = 200) {
	const id = `req-${randomUUID()}`;
	await db.insert(requestLog).values({
		id,
		deploymentId: deployments.get(projectId) ?? "",
		method: "POST",
		path: "/api/checkout?token=secret",
		url: "https://identity.example.test/api/checkout?token=secret",
		headers: {},
		statusCode,
		wallTime: 12,
		timestamp: new Date(Date.now() - 500),
	});
	return id;
}

beforeAll(async () => {
	const database = new URL(process.env.DATABASE_URL ?? "postgres://invalid/");
	if (
		!["localhost", "127.0.0.1", "[::1]"].includes(database.hostname) ||
		!database.pathname.endsWith("test")
	) {
		throw new Error(
			"Analytics identity integration tests require an explicit local test database",
		);
	}
	await db
		.insert(organization)
		.values({ id: organizationId, name: "Synthetic analytics identity" });
	for (const id of projectIds) {
		await db.insert(project).values({
			id,
			name: "Synthetic identity project",
			organizationId,
			deploymentUrl: `${id}.example.test`,
		});
		const [row] = await db
			.insert(deployment)
			.values({
				projectId: id,
				commitSha: "0".repeat(40),
				url: `https://${id}.example.test`,
			})
			.returning({ id: deployment.id });
		deployments.set(id, row?.id ?? "");
		await saveAnalyticsConfig(
			id,
			id === projectOff ? baseConfig : { ...baseConfig, ...flags },
		);
		keys.set(id, {
			browser: (await createAnalyticsKey(id, "browser", "Synthetic browser"))
				.key,
			server: (await createAnalyticsKey(id, "server", "Synthetic server")).key,
		});
		const site = await saveWebAnalyticsSite(id, {
			enabled: true,
			autoInject: true,
		});
		siteTokens.set(id, site?.siteToken ?? "");
	}
});

afterAll(async () => {
	for (const id of projectIds) {
		await db
			.delete(requestLog)
			.where(sql`${requestLog.deploymentId} = ${deployments.get(id) ?? ""}`);
		await db.execute(
			sql`DELETE FROM web_analytics_event WHERE project_id = ${id}`,
		);
		await db.execute(
			sql`DELETE FROM web_analytics_session WHERE project_id = ${id}`,
		);
		const redisKeys = await redisClient.keys(`wa:{${id}}:*`);
		if (redisKeys.length) {
			await redisClient.del(...redisKeys);
		}
	}
	await db
		.delete(organization)
		.where(sql`${organization.id} = ${organizationId}`);
	await Promise.all([
		redisClient.quit(),
		streamsRedisClient.quit(),
		closeDatabase(),
	]);
});

describe("opt-in flags", () => {
	test("both flags default off and identity is never persisted while off", async () => {
		const config = await db.query.productAnalyticsConfig.findFirst({
			where: { projectId: projectOff },
		});
		expect(config?.identifiedUsersEnabled).toBe(false);
		expect(config?.correlationEnabled).toBe(false);
		const anonymous = randomUUID();
		expect(
			await identify(projectOff, "browser", anonymous, {
				distinctId: "user-off",
				email: "off@example.test",
			}),
		).toEqual({ accepted: 1, duplicates: 0 });
		expect(
			await db.query.productAnalyticsPerson.findMany({
				where: { projectId: projectOff },
			}),
		).toEqual([]);
		expect(await people(projectOff)).toEqual([]);
		const view = await pageview(projectOff, anonymous);
		expect(view.outcome).toBe("accepted");
		expect(
			await recordAnalyticsRequestLink(
				projectOff,
				await request(projectOff),
				anonymous,
			),
		).toBe(false);
		expect(
			await db.query.analyticsWebLink.findMany({
				where: { projectId: projectOff },
			}),
		).toEqual([]);
		await expect(
			analyticsJourney(projectOff, {
				personId: "f".repeat(64),
				offset: 0,
				limit: 10,
			}),
		).rejects.toMatchObject({ status: 404 });
	});
});

describe("identify and search", () => {
	test("stores encrypted traits with exact keyed-hash search and combined filters", async () => {
		await identify(projectA, "browser", randomUUID(), {
			distinctId: "user-ada",
			email: " Ada@Example.test ",
			organizationId: "org-shared",
		});
		await identify(projectA, "server", randomUUID(), {
			distinctId: "user-bob",
			email: "bob@example.test",
			organizationId: "org-shared",
		});
		await identify(projectA, "server", randomUUID(), {
			distinctId: "user-cy",
			email: "cy@example.test",
			organizationId: "org-other",
		});
		const raw = await db.execute<Record<string, string | null>>(
			sql`SELECT distinct_id, email, organization_id, email_hash, organization_hash FROM ${productAnalyticsPerson} WHERE project_id = ${projectA}`,
		);
		expect(raw.rows).toHaveLength(3);
		for (const row of raw.rows) {
			expect(row.distinct_id).toMatch(/^ploy:v1:/);
			expect(row.email).toMatch(/^ploy:v1:/);
			expect(row.organization_id).toMatch(/^ploy:v1:/);
			expect(row.email_hash).toMatch(/^[a-f0-9]{64}$/);
			expect(JSON.stringify(row)).not.toMatch(/example\.test|org-|user-/);
		}
		const [ada] = await people(projectA, { search: "ADA@example.test" });
		expect(ada).toMatchObject({
			distinctId: "user-ada",
			email: "ada@example.test",
			organizationId: "org-shared",
			assertion: "browser",
		});
		expect(Object.keys(ada ?? {})).not.toContain("emailHash");
		expect((await people(projectA, { search: "user-bob" }))[0]?.email).toBe(
			"bob@example.test",
		);
		expect(
			(await people(projectA, { organizationId: "org-shared" }))
				.map((person) => person.distinctId)
				.sort(),
		).toEqual(["user-ada", "user-bob"]);
		expect(
			(
				await people(projectA, {
					email: "bob@example.test",
					organizationId: "org-shared",
				})
			).map((person) => person.distinctId),
		).toEqual(["user-bob"]);
		expect(
			await people(projectA, {
				email: "cy@example.test",
				organizationId: "org-shared",
			}),
		).toEqual([]);
		expect(await people(projectA, { search: "ada" })).toEqual([]);
		expect(await people(projectA, { search: "example.test" })).toEqual([]);
	});

	test("duplicate IDs keep the first identity and retries never mutate profiles", async () => {
		const anonymous = randomUUID();
		const id = randomUUID();
		expect(
			await ingest(projectA, "browser", [
				event(anonymous, {
					id,
					name: "$identify",
					identity: { distinctId: "user-dup", email: "first@example.test" },
				}),
				event(anonymous, {
					id,
					name: "$identify",
					identity: { distinctId: "user-dup", email: "second@example.test" },
				}),
			]),
		).toEqual({ accepted: 1, duplicates: 1 });
		const [before] = await people(projectA, { search: "user-dup" });
		expect(before?.email).toBe("first@example.test");
		expect(
			await identify(
				projectA,
				"browser",
				anonymous,
				{ distinctId: "user-dup", email: "retry@example.test" },
				id,
			),
		).toEqual({ accepted: 0, duplicates: 1 });
		const [after] = await people(projectA, { search: "user-dup" });
		expect(after).toEqual(before);
		expect(await people(projectA, { search: "retry@example.test" })).toEqual(
			[],
		);
	});

	test("browser identify can neither change nor attach contexts to a server-asserted person", async () => {
		await identify(projectA, "server", randomUUID(), {
			distinctId: "user-srv",
			email: "server@example.test",
			organizationId: "org-server",
		});
		const [before] = await people(projectA, { search: "user-srv" });
		const spoofed = randomUUID();
		expect(
			await identify(projectA, "browser", spoofed, {
				distinctId: "user-srv",
				email: "spoof@example.test",
				organizationId: "org-spoof",
			}),
		).toEqual({ accepted: 1, duplicates: 0 });
		const [person] = await people(projectA, { search: "user-srv" });
		expect(person).toEqual(before);
		expect(person).toMatchObject({
			email: "server@example.test",
			organizationId: "org-server",
			assertion: "server",
		});
		expect(
			await db.query.productAnalyticsAlias.findMany({
				where: { projectId: projectA, personId: person?.id ?? "" },
			}),
		).toHaveLength(1);
		expect(await people(projectA, { search: "spoof@example.test" })).toEqual(
			[],
		);
		await identify(projectA, "server", randomUUID(), {
			distinctId: "user-srv",
			email: "server-new@example.test",
		});
		expect((await people(projectA, { search: "user-srv" }))[0]).toMatchObject({
			email: "server-new@example.test",
			organizationId: "org-server",
		});
	});

	test("server promotion detaches browser-asserted contexts without deleting events", async () => {
		const browserContext = randomUUID();
		const serverContext = randomUUID();
		await identify(projectA, "browser", browserContext, {
			distinctId: "user-promo",
			email: "claimed@example.test",
		});
		const id = await personIdFor(projectA, "user-promo");
		await identify(projectA, "server", serverContext, {
			distinctId: "user-promo",
			email: "verified@example.test",
		});
		const [person] = await people(projectA, { search: "user-promo" });
		expect(person).toMatchObject({
			id,
			assertion: "server",
			email: "verified@example.test",
		});
		const aliases = await db.query.productAnalyticsAlias.findMany({
			where: { projectId: projectA, personId: id },
		});
		expect(aliases).toHaveLength(1);
		const journey = await analyticsJourney(projectA, {
			personId: id,
			offset: 0,
			limit: 10,
		});
		expect(journey.product).toHaveLength(1);
		expect(journey.product[0]?.source).toBe("server");
	});

	test("traits follow event time and stale input does not extend expiry", async () => {
		const context = randomUUID();
		await ingest(projectA, "server", [
			event(context, {
				name: "$identify",
				identity: { distinctId: "user-time", email: "new@example.test" },
				at: new Date(Date.now() - 1000),
			}),
		]);
		const [before] = await people(projectA, { search: "user-time" });
		await ingest(projectA, "server", [
			event(context, {
				name: "$identify",
				identity: { distinctId: "user-time", email: "old@example.test" },
				at: new Date(Date.now() - 3600000),
			}),
		]);
		const [after] = await people(projectA, { search: "user-time" });
		expect(after?.email).toBe("new@example.test");
		expect(after?.expiresAt).toEqual(before?.expiresAt);
		expect(after?.lastSeenAt).toEqual(before?.lastSeenAt);
		expect(after?.firstSeenAt.getTime()).toBeLessThan(
			before?.firstSeenAt.getTime() ?? 0,
		);
	});

	test("rejects control characters in anonymous and identity values", async () => {
		await expect(
			ingest(projectA, "server", [event("$person\0user-ada")]),
		).rejects.toMatchObject({ status: 400 });
		await expect(
			identify(projectA, "server", randomUUID(), { distinctId: "bad\u0007id" }),
		).rejects.toMatchObject({ status: 400 });
	});

	test("an aliased context is never taken over; reset starts a new alias", async () => {
		const shared = randomUUID();
		await identify(projectA, "browser", shared, { distinctId: "user-owner" });
		const owner = await personIdFor(projectA, "user-owner");
		expect(
			await ingest(projectA, "browser", [
				event(shared, { identity: { distinctId: "user-intruder" } }),
			]),
		).toEqual({ accepted: 1, duplicates: 0 });
		expect(await people(projectA, { search: "user-intruder" })).toEqual([]);
		const alias = await db.query.productAnalyticsAlias.findMany({
			where: { projectId: projectA, personId: owner },
		});
		expect(alias).toHaveLength(1);
		const reset = randomUUID();
		await identify(projectA, "browser", reset, {
			distinctId: "user-intruder",
		});
		const intruder = await personIdFor(projectA, "user-intruder");
		expect(intruder).not.toBe(owner);
		expect(
			(
				await db.query.productAnalyticsAlias.findMany({
					where: { projectId: projectA, personId: owner },
				})
			).length,
		).toBe(1);
	});
});

describe("isolation and expiry", () => {
	test("the same identity is a different, unreachable person in another project", async () => {
		await identify(projectB, "server", randomUUID(), {
			distinctId: "user-ada",
			email: "ada@example.test",
			organizationId: "org-shared",
		});
		const a = await personIdFor(projectA, "user-ada");
		const b = await personIdFor(projectB, "user-ada");
		expect(a).toMatch(/^[a-f0-9]{64}$/);
		expect(b).toMatch(/^[a-f0-9]{64}$/);
		expect(a).not.toBe(b);
		expect(
			(await people(projectB, { organizationId: "org-shared" })).map(
				(person) => person.projectId,
			),
		).toEqual([projectB]);
		await expect(
			analyticsJourney(projectB, { personId: a, offset: 0, limit: 10 }),
		).rejects.toMatchObject({ status: 404 });
		await expect(eraseAnalyticsPerson(projectB, a)).rejects.toMatchObject({
			status: 404,
		});
		const config = await db.query.productAnalyticsConfig.findFirst({
			where: { projectId: projectB },
		});
		expect(
			identityLookup(
				config ?? { projectId: "", pseudonymSecret: "x" },
				"person",
				"user-ada",
			),
		).toBe(b);
	});

	test("expired profiles disappear and cleanup removes expired identity rows", async () => {
		await identify(projectA, "browser", randomUUID(), {
			distinctId: "user-expired",
			email: "expired@example.test",
			organizationId: "org-expired",
		});
		const id = await personIdFor(projectA, "user-expired");
		const past = new Date(Date.now() - 1000);
		await db
			.update(productAnalyticsPerson)
			.set({ expiresAt: past })
			.where(sql`${productAnalyticsPerson.id} = ${id}`);
		await db
			.update(productAnalyticsAlias)
			.set({ expiresAt: past })
			.where(sql`${productAnalyticsAlias.personId} = ${id}`);
		expect(await people(projectA, { search: "user-expired" })).toEqual([]);
		await expect(
			analyticsJourney(projectA, { personId: id, offset: 0, limit: 10 }),
		).rejects.toMatchObject({ status: 404 });
		const fresh = randomUUID();
		await identify(projectA, "browser", fresh, { distinctId: "user-expired" });
		const [revived] = await people(projectA, { search: "user-expired" });
		expect(revived).toMatchObject({ id, email: null, organizationId: null });
		expect(
			(
				await db.query.productAnalyticsAlias.findMany({
					where: { personId: id, expiresAt: { gt: new Date() } },
				})
			).length,
		).toBe(1);
		await db
			.update(productAnalyticsPerson)
			.set({ expiresAt: past })
			.where(sql`${productAnalyticsPerson.id} = ${id}`);
		await cleanupExpiredProductAnalytics(10000);
		expect(
			await db.query.productAnalyticsPerson.findFirst({ where: { id } }),
		).toBeUndefined();
		expect(
			await db.query.productAnalyticsAlias.findMany({
				where: { personId: id },
			}),
		).toEqual([]);
	});
});

describe("cross-view journey", () => {
	test("joins consented pageviews, product events and project-scoped requests", async () => {
		const context = randomUUID();
		await ingest(projectA, "browser", [event(context)]);
		const view = await pageview(projectA, context);
		expect(view.outcome).toBe("accepted");
		const loose = await pageview(projectA);
		await identify(projectA, "browser", context, {
			distinctId: "user-journey",
			email: "journey@example.test",
		});
		const ok = await request(projectA);
		const failed = await request(projectA, 503);
		expect(await recordAnalyticsRequestLink(projectA, ok, context)).toBe(true);
		expect(await recordAnalyticsRequestLink(projectA, failed, context)).toBe(
			true,
		);
		expect(await recordAnalyticsRequestLink(projectA, ok, randomUUID())).toBe(
			false,
		);
		const foreign = await request(projectB);
		await recordAnalyticsRequestLink(projectA, foreign, context);
		const id = await personIdFor(projectA, "user-journey");
		const journey = await analyticsJourney(projectA, {
			personId: id,
			offset: 0,
			limit: 50,
		});
		expect(journey.correlated).toBe(true);
		expect(journey.person).toMatchObject({
			distinctId: "user-journey",
			email: "journey@example.test",
		});
		expect(journey.product.map((e) => e.name).sort()).toEqual([
			"$identify",
			"checkout.completed",
		]);
		expect(journey.product.every((e) => e.personId === id)).toBe(true);
		expect(journey.web.map((e) => e.eventId)).toEqual([view.id]);
		expect(journey.web.map((e) => e.eventId)).not.toContain(loose.id);
		expect(journey.requests.map((r) => r.id).sort()).toEqual(
			[ok, failed].sort(),
		);
		expect(journey.requests.map((r) => r.statusCode).sort()).toEqual([
			200, 503,
		]);
		const fromPageview = await analyticsJourney(projectA, {
			webEventId: view.id,
			offset: 0,
			limit: 50,
		});
		expect(fromPageview.product).toHaveLength(2);
		expect(fromPageview.product[0]?.personId).toBe(id);
		const visits = await analyticsVisits(projectA, { offset: 0, limit: 100 });
		expect(visits.visits.find((v) => v.eventId === view.id)?.correlated).toBe(
			true,
		);
		expect(visits.visits.find((v) => v.eventId === loose.id)?.correlated).toBe(
			false,
		);
		const events = await readAnalyticsEvents(
			projectA,
			new Date(Date.now() - 3600000),
			new Date(),
		);
		expect(
			events
				.filter((e) => e.anonymousId === journey.product[0]?.anonymousId)
				.map((e) => e.personId),
		).toEqual([id, id]);
		expect(
			await analyticsJourney(projectB, {
				webEventId: view.id,
				offset: 0,
				limit: 10,
			}).catch((error: { status: number }) => error.status),
		).toBe(404);
	});

	test("context beacons link only an existing pageview, once, without counting it", async () => {
		const context = randomUUID();
		const view = await pageview(projectA);
		const count = async () =>
			Number(
				(
					await db.execute<{ n: string }>(
						sql`SELECT count(*)::text AS n FROM web_analytics_event WHERE project_id = ${projectA}`,
					)
				).rows[0]?.n,
			);
		const before = await count();
		expect(await recordAnalyticsWebLink(projectA, view.id, context)).toBe(true);
		expect(await recordAnalyticsWebLink(projectA, view.id, randomUUID())).toBe(
			false,
		);
		expect(await recordAnalyticsWebLink(projectA, randomUUID(), context)).toBe(
			false,
		);
		expect(await recordAnalyticsWebLink(projectB, view.id, context)).toBe(
			false,
		);
		expect(await count()).toBe(before);
		const links = await db.query.analyticsWebLink.findMany({
			where: { projectId: projectA, eventId: view.id },
		});
		expect(links).toHaveLength(1);
	});

	test("disabling flags stops new writes but keeps history browsable until erased", async () => {
		const context = randomUUID();
		await identify(projectB, "browser", context, { distinctId: "user-hide" });
		const view = await pageview(projectB, context);
		const id = await personIdFor(projectB, "user-hide");
		await saveAnalyticsConfig(projectB, baseConfig);
		expect(
			await recordAnalyticsWebLink(
				projectB,
				(await pageview(projectB)).id,
				context,
			),
		).toBe(false);
		expect(
			await recordAnalyticsRequestLink(
				projectB,
				await request(projectB),
				context,
			),
		).toBe(false);
		await identify(projectB, "browser", randomUUID(), {
			distinctId: "user-after-disable",
		});
		expect(await people(projectB, { search: "user-after-disable" })).toEqual(
			[],
		);
		const kept = await analyticsJourney(projectB, {
			personId: id,
			offset: 0,
			limit: 10,
		});
		expect(kept.correlated).toBe(true);
		expect(kept.web.map((e) => e.eventId)).toEqual([view.id]);
		expect((await people(projectB)).map((p) => p.distinctId).sort()).toContain(
			"user-hide",
		);
		await saveAnalyticsConfig(projectB, { ...baseConfig, ...flags });
	});

	test("erasure removes one person's events and links but keeps others", async () => {
		const context = randomUUID();
		const other = randomUUID();
		await ingest(projectA, "browser", [event(context)]);
		await identify(projectA, "browser", context, { distinctId: "user-erase" });
		await identify(projectA, "browser", other, { distinctId: "user-keep" });
		const view = await pageview(projectA, context);
		const req = await request(projectA);
		await recordAnalyticsRequestLink(projectA, req, context);
		const id = await personIdFor(projectA, "user-erase");
		const keep = await personIdFor(projectA, "user-keep");
		expect(await eraseAnalyticsPerson(projectA, id)).toEqual({
			deletedEvents: 2,
			unlinkedPageviews: 1,
			unlinkedRequests: 1,
		});
		expect(await people(projectA, { search: "user-erase" })).toEqual([]);
		expect(
			await db.query.analyticsWebLink.findFirst({
				where: { projectId: projectA, eventId: view.id },
			}),
		).toBeUndefined();
		expect(
			await db.query.analyticsRequestLink.findFirst({
				where: { projectId: projectA, requestId: req },
			}),
		).toBeUndefined();
		expect(
			await db.query.webAnalyticsEvent.findFirst({
				where: { projectId: projectA, eventId: view.id },
			}),
		).toBeDefined();
		expect(
			await db.query.requestLog.findFirst({ where: { id: req } }),
		).toBeDefined();
		expect(
			(
				await analyticsJourney(projectA, {
					personId: keep,
					offset: 0,
					limit: 10,
				})
			).product,
		).toHaveLength(1);
	});

	test("erasing all identity data removes profiles and links only", async () => {
		const context = randomUUID();
		await identify(projectB, "server", context, { distinctId: "user-all" });
		await pageview(projectB, context);
		await recordAnalyticsRequestLink(
			projectB,
			await request(projectB),
			context,
		);
		const before = await readAnalyticsEvents(
			projectB,
			new Date(Date.now() - 3600000),
			new Date(),
		);
		const result = await eraseAnalyticsIdentityData(projectB);
		expect(result.deletedPeople).toBeGreaterThan(0);
		expect(result.unlinkedPageviews).toBeGreaterThan(0);
		expect(result.unlinkedRequests).toBeGreaterThan(0);
		expect(await people(projectB)).toEqual([]);
		const after = await readAnalyticsEvents(
			projectB,
			new Date(Date.now() - 3600000),
			new Date(),
		);
		expect(after).toHaveLength(before.length);
		expect(after.every((e) => e.personId === null)).toBe(true);
		expect(await people(projectA)).not.toEqual([]);
	});

	test("Web Analytics erasure also removes pageview links", async () => {
		const context = randomUUID();
		await pageview(projectB, context);
		expect(
			(
				await db.query.analyticsWebLink.findMany({
					where: { projectId: projectB },
				})
			).length,
		).toBeGreaterThan(0);
		await deleteWebAnalyticsData(projectB);
		expect(
			await db.query.analyticsWebLink.findMany({
				where: { projectId: projectB },
			}),
		).toEqual([]);
	});
});

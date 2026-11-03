import { randomUUID } from "node:crypto";

import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
} from "vitest";

import { redisClient, streamsRedisClient } from "@meetploy/cache";
import {
	closeDatabase,
	db,
	organization,
	project,
	sql,
	webAnalyticsEvent,
	webAnalyticsSession,
	webAnalyticsSite,
} from "@meetploy/db";

import {
	cleanupExpiredWebAnalytics,
	cleanupWebAnalyticsBeyondRetention,
	deleteWebAnalyticsData,
	ingestWebAnalyticsBeacon,
	saveWebAnalyticsSite,
	webAnalyticsBreakdown,
	webAnalyticsSummary,
} from "./web-analytics.js";

const DAY = 24 * 60 * 60 * 1000;
const MINUTE = 60 * 1000;
const organizationId = `web-analytics-test-${randomUUID()}`;
const projectIds = [`wa-a-${randomUUID()}`, `wa-b-${randomUUID()}`];
const [projectA, projectB] = projectIds as [string, string];
const tokens = new Map<string, string>();
const UA =
	"Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15";
// Simulated times sit in the future so absolute Redis expiries stay ahead of
// the real clock; each test uses its own day.
let day = Math.floor(Date.now() / DAY) * DAY + 3 * DAY;
let base = day;

function at(offsetMs: number) {
	return new Date(base + offsetMs);
}

function send(
	offsetMs: number,
	options: {
		projectId?: string;
		ip?: string;
		ua?: string;
		path?: string;
		ref?: string;
		id?: string;
		site?: string;
		deploymentId?: string;
	} = {},
) {
	const projectId = options.projectId ?? projectA;
	return ingestWebAnalyticsBeacon(redisClient, {
		projectId,
		deploymentId: options.deploymentId ?? "deployment-1",
		host: "shop.example.test",
		clientIp: options.ip ?? "198.51.100.1",
		userAgent: options.ua ?? UA,
		beacon: {
			v: 1,
			site: options.site ?? tokens.get(projectId),
			id: options.id ?? randomUUID(),
			path: options.path ?? "/",
			ref: options.ref,
			nav: "load",
		},
		now: at(offsetMs),
	});
}

async function sessions(projectId = projectA) {
	return await db.query.webAnalyticsSession.findMany({
		where: { projectId },
		orderBy: { startedAt: "asc" },
	});
}

async function events(projectId = projectA) {
	return await db.query.webAnalyticsEvent.findMany({
		where: { projectId },
		orderBy: { occurredAt: "asc" },
	});
}

async function purgeRows() {
	for (const id of projectIds) {
		await db
			.delete(webAnalyticsEvent)
			.where(sql`${webAnalyticsEvent.projectId} = ${id}`);
		await db
			.delete(webAnalyticsSession)
			.where(sql`${webAnalyticsSession.projectId} = ${id}`);
	}
}

beforeAll(async () => {
	const database = new URL(process.env.DATABASE_URL ?? "postgres://invalid/");
	if (
		!["localhost", "127.0.0.1", "[::1]"].includes(database.hostname) ||
		!database.pathname.endsWith("test")
	) {
		throw new Error(
			"Web analytics integration tests require an explicit local test database",
		);
	}
	await db
		.insert(organization)
		.values({ id: organizationId, name: "Synthetic web analytics" });
	await db.insert(project).values(
		projectIds.map((id) => ({
			id,
			name: "Synthetic web analytics project",
			organizationId,
			deploymentUrl: `${id}.example.invalid`,
		})),
	);
	for (const id of projectIds) {
		const site = await saveWebAnalyticsSite(id, {
			enabled: true,
			autoInject: true,
		});
		tokens.set(id, site.siteToken);
	}
});

beforeEach(async () => {
	await purgeRows();
	day += 3 * DAY;
	base = day + 10 * 60 * MINUTE;
});

afterAll(async () => {
	await purgeRows();
	await db
		.delete(organization)
		.where(sql`${organization.id} = ${organizationId}`);
	for (const id of projectIds) {
		const keys = await redisClient.keys(`wa:{${id}}:*`);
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

describe("ingestion", () => {
	test("stores sanitized pageviews without raw IPs or user agents", async () => {
		expect(
			await send(0, {
				ip: "203.0.113.77",
				path: "/users/someone%40example.test/reset/Ab3dEf6hIj9kLm2nOp5qRs8t?token=secret#frag",
				ref: "shop.example.test",
			}),
		).toBe("accepted");
		const [event] = await events();
		expect(event).toMatchObject({
			path: "/users/:redacted/reset/:token",
			referrerHost: null,
			device: "desktop",
			browser: "Safari",
		});
		const stored = JSON.stringify([event, ...(await sessions())]);
		expect(stored).not.toContain("203.0.113.77");
		expect(stored).not.toContain("Macintosh");
		expect(stored).not.toContain("secret");
	});

	test("filters known bots and invalid beacons without storing them", async () => {
		expect(await send(0, { ua: "Googlebot/2.1" })).toBe("filtered");
		expect(await send(0, { ua: "curl/8.0" })).toBe("filtered");
		expect(await send(0, { path: "https://evil.example/" })).toBe("invalid");
		expect(await send(0, { id: "not-a-uuid" })).toBe("invalid");
		expect(await events()).toHaveLength(0);
	});

	test("keeps sites isolated by token", async () => {
		expect(
			await send(0, { projectId: projectB, site: tokens.get(projectA) }),
		).toBe("invalid");
		expect(await events(projectB)).toHaveLength(0);
	});

	test("deduplicates retries and concurrent duplicates of one event", async () => {
		const id = randomUUID();
		const outcomes = await Promise.all(
			Array.from({ length: 5 }, () => send(0, { id })),
		);
		expect(outcomes.filter((o) => o === "accepted")).toHaveLength(1);
		expect(await send(5 * MINUTE, { id })).toBe("duplicate");
		expect(await events()).toHaveLength(1);
		const [session] = await sessions();
		expect(session).toMatchObject({ pageviews: 1 });
		expect(session.lastSeenAt.getTime()).toBe(base);
	});

	test("a replay whose Redis marker was lost never touches the session", async () => {
		const id = randomUUID();
		const ip = "198.51.100.40";
		expect(await send(0, { id, ip })).toBe("accepted");
		await redisClient.del(`wa:{${projectA}}:event:${id}`);
		expect(await send(29 * MINUTE, { id, ip })).toBe("duplicate");
		expect(await send(31 * MINUTE, { ip })).toBe("accepted");
		const rows = await sessions();
		expect(rows).toHaveLength(2);
		expect(rows.every((session) => session.pageviews === 1)).toBe(true);
	});

	test("concurrent duplicates at an idle boundary leave one session", async () => {
		const id = randomUUID();
		const ip = "198.51.100.41";
		expect(await send(0, { ip })).toBe("accepted");
		await redisClient.del(
			...(await redisClient.keys(`wa:{${projectA}}:event:*`)),
		);
		const outcomes = await Promise.all([
			send(29 * MINUTE, { id, ip }),
			send(29 * MINUTE + 2000, { id, ip }),
			send(29 * MINUTE + 1000, { id, ip }),
		]);
		expect(outcomes.filter((o) => o === "accepted")).toHaveLength(1);
		expect(await send(60 * MINUTE, { ip })).toBe("accepted");
		const rows = await sessions();
		expect(rows.map((session) => session.pageviews)).toEqual([2, 1]);
	});

	test("never acknowledges an event the database did not commit", async () => {
		const id = randomUUID();
		await db
			.update(webAnalyticsSite)
			.set({ enabled: false })
			.where(sql`${webAnalyticsSite.projectId} = ${projectA}`);
		// A stale cached config still says enabled; the row is authoritative.
		const stale = await ingestWebAnalyticsBeacon(
			redisClient,
			{
				projectId: projectA,
				deploymentId: "deployment-1",
				host: "shop.example.test",
				clientIp: "198.51.100.1",
				userAgent: UA,
				beacon: {
					v: 1,
					site: tokens.get(projectA),
					id,
					path: "/",
					nav: "load",
				},
				now: at(0),
			},
			() =>
				Promise.resolve({
					enabled: true,
					autoInject: true,
					siteToken: tokens.get(projectA)!,
					retentionDays: 7,
				}),
		);
		expect(stale).toBe("disabled");
		await db
			.update(webAnalyticsSite)
			.set({ enabled: true })
			.where(sql`${webAnalyticsSite.projectId} = ${projectA}`);
		expect(await send(0, { id })).toBe("accepted");
	});

	test("rate limits per visitor", async () => {
		process.env.WEB_ANALYTICS_VISITOR_EVENTS_PER_MINUTE = "2";
		try {
			const outcomes = [
				await send(0, { ip: "198.51.100.50" }),
				await send(1000, { ip: "198.51.100.50" }),
				await send(2000, { ip: "198.51.100.50" }),
				await send(3000, { ip: "198.51.100.51" }),
			];
			expect(outcomes).toEqual([
				"accepted",
				"accepted",
				"rate_limited",
				"accepted",
			]);
		} finally {
			delete process.env.WEB_ANALYTICS_VISITOR_EVENTS_PER_MINUTE;
		}
	});
});

describe("sessions and identity", () => {
	test("ends sessions after 30 idle minutes and survives deploys", async () => {
		await send(0, { deploymentId: "deployment-1" });
		await send(20 * MINUTE, { deploymentId: "deployment-2", path: "/b" });
		await send(51 * MINUTE, { path: "/c" });
		const rows = await sessions();
		expect(rows.map((s) => [s.pageviews, s.entryPath, s.exitPath])).toEqual([
			[2, "/", "/b"],
			[1, "/c", "/c"],
		]);
		expect(new Set((await events()).map((e) => e.visitorHash)).size).toBe(1);
	});

	test("rotates visitor hashes at midnight but continues the session", async () => {
		base = day + DAY - 5 * MINUTE;
		await send(0, { path: "/before" });
		await send(10 * MINUTE, { path: "/after" });
		const stored = await events();
		expect(stored[0].visitorHash).not.toBe(stored[1].visitorHash);
		expect(stored[0].sessionId).toBe(stored[1].sessionId);
		const [session] = await sessions();
		expect(session).toMatchObject({
			pageviews: 2,
			entryPath: "/before",
			exitPath: "/after",
		});
		expect(session.startedAt.getTime()).toBe(base);
	});

	test("keeps one session when midnight events are processed in reverse", async () => {
		base = day + DAY - 10 * MINUTE;
		await send(0, { ip: "198.51.100.60", path: "/start" });
		await send(10 * MINUTE + 1000, { ip: "198.51.100.60", path: "/new-day" });
		await send(10 * MINUTE - 1000, { ip: "198.51.100.60", path: "/late" });
		await send(12 * MINUTE, { ip: "198.51.100.60", path: "/next" });
		expect(new Set((await events()).map((e) => e.sessionId)).size).toBe(1);
		const [session] = await sessions();
		expect(session).toMatchObject({
			pageviews: 4,
			entryPath: "/start",
			exitPath: "/next",
		});
	});

	test("joins first-ever events either side of midnight in any order", async () => {
		base = day + DAY;
		expect(await send(1, { ip: "198.51.100.61", path: "/after" })).toBe(
			"accepted",
		);
		expect(await send(-1, { ip: "198.51.100.61", path: "/before" })).toBe(
			"accepted",
		);
		const stored = await events();
		expect(stored[0].visitorHash).not.toBe(stored[1].visitorHash);
		expect(new Set(stored.map((e) => e.sessionId)).size).toBe(1);
		const [session] = await sessions();
		expect(session).toMatchObject({
			pageviews: 2,
			entryPath: "/before",
			exitPath: "/after",
		});
	});

	test("joins concurrent first events either side of midnight", async () => {
		base = day + DAY;
		await Promise.all([
			send(2, { ip: "198.51.100.62" }),
			send(-2, { ip: "198.51.100.62" }),
			send(3, { ip: "198.51.100.62" }),
			send(-3, { ip: "198.51.100.62" }),
		]);
		expect(new Set((await events()).map((e) => e.sessionId)).size).toBe(1);
	});

	test("splits events exactly 30 minutes apart in either order", async () => {
		await send(0, { ip: "198.51.100.64" });
		await send(30 * MINUTE, { ip: "198.51.100.64" });
		await send(30 * MINUTE, { ip: "198.51.100.65" });
		await send(0, { ip: "198.51.100.65" });
		const rows = await sessions();
		expect(rows).toHaveLength(4);
		expect(rows.every((session) => session.pageviews === 1)).toBe(true);
	});

	test("does not join a next-day session more than 30 minutes later", async () => {
		base = day + DAY;
		await send(31 * MINUTE, { ip: "198.51.100.63" });
		await send(-MINUTE, { ip: "198.51.100.63" });
		expect(await sessions()).toHaveLength(2);
	});

	test("orders the session start by event time, not commit order", async () => {
		await send(60 * 1000, { ip: "198.51.100.70", path: "/second" });
		await send(0, { ip: "198.51.100.70", path: "/first" });
		const [session] = await sessions();
		expect(session).toMatchObject({
			pageviews: 2,
			entryPath: "/first",
			exitPath: "/second",
		});
		expect(session.startedAt.getTime()).toBe(base);
	});

	test("never recreates a previous day's salt", async () => {
		base = day + DAY + 5 * MINUTE;
		await send(0, { ip: "198.51.100.80" });
		const previous = new Date(day).toISOString().slice(0, 10);
		expect(await redisClient.exists(`wa:{${projectA}}:salt:${previous}`)).toBe(
			0,
		);
		const today = new Date(day + DAY).toISOString().slice(0, 10);
		const ttl = await redisClient.pexpiretime(`wa:{${projectA}}:salt:${today}`);
		expect(ttl).toBe(day + 2 * DAY + 35 * MINUTE);
	});
});

describe("reports", () => {
	test("counts every visitor with a pageview in range, not first-seen", async () => {
		await send(-60 * MINUTE, { ip: "198.51.100.90" });
		await send(30 * MINUTE, { ip: "198.51.100.90" });
		await send(40 * MINUTE, { ip: "198.51.100.91" });
		const summary = await webAnalyticsSummary(projectA, {
			from: at(0),
			to: at(60 * MINUTE),
			bucket: "hour",
			notBefore: new Date(0),
		});
		expect(summary).toMatchObject({ pageviews: 2, visitors: 2 });
		expect(summary.series).toHaveLength(1);
	});

	test("measures bounces over the cohort of sessions started in range", async () => {
		// Started before the range: excluded from the cohort.
		await send(-10 * MINUTE, { ip: "198.51.100.100" });
		await send(10 * MINUTE, { ip: "198.51.100.100" });
		// Single pageview: a bounce.
		await send(30 * MINUTE, { ip: "198.51.100.101" });
		// Continues after the range end: not a bounce.
		await send(50 * MINUTE, { ip: "198.51.100.102", path: "/landing" });
		await send(70 * MINUTE, { ip: "198.51.100.102", path: "/checkout" });
		const summary = await webAnalyticsSummary(projectA, {
			from: at(0),
			to: at(60 * MINUTE),
			bucket: "hour",
			notBefore: new Date(0),
		});
		expect(summary).toMatchObject({
			pageviews: 3,
			visitors: 3,
			sessions: 2,
			bounces: 1,
			bounceRate: 0.5,
			pagesPerSession: 1.5,
		});
		expect(
			await webAnalyticsBreakdown(
				projectA,
				{ from: at(0), to: at(60 * MINUTE), notBefore: new Date(0) },
				"entry",
				10,
			),
		).toEqual([
			{ key: "/", count: 1, visitors: null },
			{ key: "/landing", count: 1, visitors: null },
		]);
	});

	test("counts a returning person once per day across a two-day range", async () => {
		base = day + 12 * 60 * MINUTE;
		await send(0, { ip: "198.51.100.110" });
		await send(DAY, { ip: "198.51.100.110" });
		const summary = await webAnalyticsSummary(projectA, {
			from: new Date(day),
			to: new Date(day + 2 * DAY),
			bucket: "day",
			notBefore: new Date(0),
		});
		expect(summary).toMatchObject({ pageviews: 2, visitors: 2, sessions: 2 });
		expect(summary.series.map((point) => point.visitors)).toEqual([1, 1]);
	});

	test("hides expired rows and cleans them up", async () => {
		await send(0);
		await db
			.update(webAnalyticsEvent)
			.set({ expiresAt: new Date(Date.now() - 1000) })
			.where(sql`${webAnalyticsEvent.projectId} = ${projectA}`);
		await db
			.update(webAnalyticsSession)
			.set({ expiresAt: new Date(Date.now() - 1000) })
			.where(sql`${webAnalyticsSession.projectId} = ${projectA}`);
		const summary = await webAnalyticsSummary(projectA, {
			from: at(-MINUTE),
			to: at(MINUTE),
			bucket: "hour",
			notBefore: new Date(0),
		});
		expect(summary).toMatchObject({ pageviews: 0, sessions: 0 });
		expect(await cleanupExpiredWebAnalytics(100)).toBeGreaterThanOrEqual(2);
		expect(await events()).toHaveLength(0);
	});
});

describe("retention", () => {
	test("applies the organization's current retention to existing rows", async () => {
		await send(0, { ip: "198.51.100.120" });
		await send(2 * 60 * MINUTE, { ip: "198.51.100.121" });
		const cutoff = at(60 * MINUTE);
		const summary = await webAnalyticsSummary(projectA, {
			from: at(-MINUTE),
			to: at(3 * 60 * MINUTE),
			bucket: "hour",
			notBefore: cutoff,
		});
		expect(summary).toMatchObject({ pageviews: 1, visitors: 1, sessions: 1 });
		expect(
			await cleanupWebAnalyticsBeyondRetention(["other-org"], cutoff, 100),
		).toBe(0);
		expect(
			await cleanupWebAnalyticsBeyondRetention([organizationId], cutoff, 100),
		).toBe(2);
		expect(await events()).toHaveLength(1);
		expect(await sessions()).toHaveLength(1);
	});
});

describe("deletion", () => {
	test("disables, rotates the token and purges data", async () => {
		await send(0, { projectId: projectB });
		const oldToken = tokens.get(projectB)!;
		await deleteWebAnalyticsData(projectB);
		expect(await events(projectB)).toHaveLength(0);
		expect(await sessions(projectB)).toHaveLength(0);
		const site = await db.query.webAnalyticsSite.findFirst({
			where: { projectId: projectB },
		});
		expect(site).toMatchObject({ enabled: false });
		expect(site!.siteToken).not.toBe(oldToken);
		expect(await send(MINUTE, { projectId: projectB })).toBe("disabled");
	});
});

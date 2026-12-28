import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { redisClient, streamsRedisClient } from "@meetploy/cache";
import {
	closeDatabase,
	db,
	eq,
	organization,
	project,
	RequestLogs,
	productAnalyticsEvent,
	sql,
} from "@meetploy/db";

import { configInputSchema } from "./product-analytics-validation.js";
import {
	createAnalyticsKey,
	deleteAnalyticsData,
	ingestProductAnalytics,
	readAnalyticsEvents,
	revokeAnalyticsKey,
	saveAnalyticsConfig,
	ingestVerifiedAuthAnalytics as ingestVerifiedPinned,
	postgresAnalyticsStore,
} from "./product-analytics.js";

const organizationId = `analytics-test-${randomUUID()}`;
const projectIds = [
	`analytics-a-${randomUUID()}`,
	`analytics-b-${randomUUID()}`,
	`analytics-c-${randomUUID()}`,
];
const now = new Date();
const origin = "https://analytics-test.example.invalid";
const input = configInputSchema.parse({
	enabled: true,
	allowedOrigins: [origin],
	eventSchemas: [
		{
			name: "checkout.completed",
			version: 1,
			properties: {
				plan: { type: "string" },
				email: { type: "string" },
				apiToken: { type: "string" },
			},
		},
	],
	monthlyEventLimit: 2,
	retentionDays: 7,
});
let browserKeyA: { id: string; key: string };
let serverKeyB: { id: string; key: string };
const eventId = randomUUID();
function payload(id = eventId) {
	return {
		version: 1,
		consent: true,
		events: [
			{
				id,
				name: "checkout.completed",
				version: 1,
				timestamp: new Date(now.getTime() - 1000).toISOString(),
				anonymousId: "local-test-anonymous-person",
				properties: {
					plan: "starter",
					email: "synthetic@example.invalid",
					apiToken: "synthetic-test-token",
				},
				context: {
					page: {
						path: "/checkout?token=synthetic-secret",
						referrer: "https://referrer.example.invalid/path?token=secret",
					},
					campaign: { source: "Test", medium: "Email" },
					country: "de",
					device: "desktop",
				},
			},
		],
	};
}

beforeAll(async () => {
	const database = new URL(process.env.DATABASE_URL ?? "postgres://invalid/");
	if (
		!["localhost", "127.0.0.1", "[::1]"].includes(database.hostname) ||
		!database.pathname.endsWith("test")
	) {
		throw new Error(
			"Analytics integration tests require an explicit local test database",
		);
	}
	await db
		.insert(organization)
		.values({ id: organizationId, name: "Synthetic analytics integration" });
	await db.insert(project).values(
		projectIds.map((id) => ({
			id,
			name: "Synthetic analytics project",
			organizationId,
			deploymentUrl: `${id}.example.invalid`,
		})),
	);
	for (const id of projectIds) {
		await saveAnalyticsConfig(id, input);
	}
	browserKeyA = await createAnalyticsKey(
		projectIds[0],
		"browser",
		"Synthetic browser key",
	);
	serverKeyB = await createAnalyticsKey(
		projectIds[1],
		"server",
		"Synthetic server key",
	);
});
afterAll(async () => {
	await db
		.delete(organization)
		.where(sql`${organization.id}=${organizationId}`);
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

describe("real Postgres and Redis analytics admission", () => {
	test("atomically deduplicates concurrent identical event IDs per project", async () => {
		const results = await Promise.all(
			Array.from({ length: 10 }, () =>
				ingestProductAnalytics(browserKeyA.key, origin, payload(), now),
			),
		);
		expect(results.reduce((n, r) => n + r.accepted, 0)).toBe(1);
		expect(results.reduce((n, r) => n + r.duplicates, 0)).toBe(9);
		const stored = await db.query.productAnalyticsEvent.findMany({
			where: { projectId: projectIds[0] },
		});
		expect(stored).toHaveLength(1);
		expect(stored[0]).toMatchObject({
			properties: { plan: "starter" },
			dimensions: {
				path: "/checkout",
				referrer: "referrer.example.invalid",
				utm_source: "test",
				utm_medium: "email",
				country: "DE",
				device: "desktop",
			},
			actorId: null,
		});
		expect(JSON.stringify(stored)).not.toContain("synthetic-secret");
		expect(JSON.stringify(stored)).not.toContain("synthetic@example.invalid");
		expect(JSON.stringify(stored)).not.toContain("local-test-anonymous-person");
		expect(stored[0].anonymousId).toMatch(/^[a-f0-9]{64}$/);
	});
	test("same event ID can independently exist in another key-pinned project with different pseudonym", async () => {
		expect(
			await ingestProductAnalytics(serverKeyB.key, undefined, payload(), now),
		).toEqual({ accepted: 1, duplicates: 0 });
		const a = await db.query.productAnalyticsEvent.findFirst({
			where: { projectId: projectIds[0], eventId },
		});
		const b = await db.query.productAnalyticsEvent.findFirst({
			where: { projectId: projectIds[1], eventId },
		});
		expect(a?.anonymousId).not.toBe(b?.anonymousId);
	});
	test("atomic monthly budget admits only one remaining event under a concurrent race", async () => {
		const results = await Promise.allSettled(
			Array.from({ length: 10 }, () =>
				ingestProductAnalytics(
					browserKeyA.key,
					origin,
					payload(randomUUID()),
					now,
				),
			),
		);
		expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
		const rejected = results.filter((r) => r.status === "rejected");
		expect(rejected).toHaveLength(9);
		for (const r of rejected) {
			if (r.status === "rejected") {
				expect(r.reason.status).toBe(429);
			}
		}
		expect(
			(
				await db.query.productAnalyticsBudget.findFirst({
					where: {
						projectId: projectIds[0],
						month: now.toISOString().slice(0, 7),
					},
				})
			)?.events,
		).toBe(2);
		expect(
			await ingestProductAnalytics(browserKeyA.key, origin, payload(), now),
		).toEqual({ accepted: 0, duplicates: 1 });
	});
	test("takes no event while the request logs of the project are off", async () => {
		const id = randomUUID();
		const setting = async (requestLogs: RequestLogs) =>
			await db
				.update(project)
				.set({ requestLogs })
				.where(eq(project.id, projectIds[1]));
		await setting(RequestLogs.OFF);
		await expect(
			ingestProductAnalytics(serverKeyB.key, undefined, payload(id), now),
		).rejects.toMatchObject({ status: 403 });
		expect(
			await db.query.productAnalyticsEvent.findFirst({
				where: { projectId: projectIds[1], eventId: id },
			}),
		).toBeUndefined();
		await setting(RequestLogs.FULL);
	});
	test("consent, origin, scope and identity rejections never persist rows", async () => {
		await expect(
			ingestProductAnalytics(
				serverKeyB.key,
				undefined,
				{ ...payload(randomUUID()), consent: false },
				now,
			),
		).rejects.toMatchObject({ status: 400 });
		await expect(
			ingestProductAnalytics(
				browserKeyA.key,
				"https://evil.example.invalid",
				payload(randomUUID()),
				now,
			),
		).rejects.toMatchObject({ status: 403 });
		await expect(
			ingestProductAnalytics(
				serverKeyB.key,
				origin,
				payload(randomUUID()),
				now,
			),
		).rejects.toMatchObject({ status: 403 });
		const claim = payload(randomUUID());
		await expect(
			ingestProductAnalytics(
				serverKeyB.key,
				undefined,
				{ ...claim, projectId: projectIds[0] },
				now,
			),
		).rejects.toMatchObject({ status: 400 });
		await expect(
			ingestProductAnalytics(
				serverKeyB.key,
				undefined,
				{ ...claim, events: [{ ...claim.events[0], userId: "forged-user" }] },
				now,
			),
		).rejects.toMatchObject({ status: 400 });
		expect(
			await db.query.productAnalyticsEvent.findMany({
				where: { projectId: projectIds[1] },
			}),
		).toHaveLength(1);
	});
	test("retention is enforced independently of asynchronous physical cleanup", async () => {
		const expiredAt = new Date(now.getTime() - 1);
		await db.insert(productAnalyticsEvent).values({
			projectId: projectIds[1],
			eventId: randomUUID(),
			name: "checkout.completed",
			version: 1,
			occurredAt: new Date(now.getTime() - 86400000),
			receivedAt: now,
			expiresAt: expiredAt,
			anonymousId: "expired-test-pseudonym",
			source: "server",
			properties: {},
			dimensions: {},
		});
		const rows = await readAnalyticsEvents(
			projectIds[1],
			new Date(now.getTime() - 2 * 86400000),
			new Date(now.getTime() + 1),
			now,
		);
		expect(rows.map((e) => e.anonymousId)).not.toContain(
			"expired-test-pseudonym",
		);
	});
	test("revoked keys cannot race into newly admitted writes", async () => {
		await revokeAnalyticsKey(projectIds[1], serverKeyB.id);
		await expect(
			ingestProductAnalytics(
				serverKeyB.key,
				undefined,
				payload(randomUUID()),
				now,
			),
		).rejects.toMatchObject({ status: 401 });
	});
	test("deleting and recreating config cannot reset the monthly budget", async () => {
		await deleteAnalyticsData(projectIds[0]);
		expect(
			await db.query.productAnalyticsEvent.findMany({
				where: { projectId: projectIds[0] },
			}),
		).toHaveLength(0);
		expect(
			(
				await db.query.productAnalyticsBudget.findFirst({
					where: {
						projectId: projectIds[0],
						month: now.toISOString().slice(0, 7),
					},
				})
			)?.events,
		).toBe(2);
		await saveAnalyticsConfig(projectIds[0], input);
		const replacement = await createAnalyticsKey(
			projectIds[0],
			"server",
			"Synthetic replacement",
		);
		await expect(
			ingestProductAnalytics(
				replacement.key,
				undefined,
				payload(randomUUID()),
				now,
			),
		).rejects.toMatchObject({ status: 429 });
	});
});
test("verified Auth adapter pins opt-in, origin, secret generation and shares atomic admission", async () => {
	const projectId = projectIds[2];
	const config = await db.query.productAnalyticsConfig.findFirst({
		where: { projectId },
	});
	if (!config) {
		throw new Error("Missing test analytics configuration");
	}
	const actorId = `pauth_${"a".repeat(64)}`;
	const id = randomUUID();
	await expect(
		ingestVerifiedAuthAnalytics(
			projectId,
			origin,
			payload(id),
			actorId,
			config.pseudonymSecret,
			now,
		),
	).rejects.toMatchObject({ status: 403 });
	await saveAnalyticsConfig(projectId, { ...input, authIdentityEnabled: true });
	await expect(
		ingestVerifiedAuthAnalytics(
			projectId,
			origin,
			payload(id),
			"client-forged-user-id",
			config.pseudonymSecret,
			now,
		),
	).rejects.toMatchObject({ status: 400 });
	await expect(
		ingestVerifiedAuthAnalytics(
			projectId,
			"https://evil.example.invalid",
			payload(id),
			actorId,
			config.pseudonymSecret,
			now,
		),
	).rejects.toMatchObject({ status: 403 });
	await expect(
		ingestVerifiedAuthAnalytics(
			projectId,
			origin,
			payload(id),
			actorId,
			"stale-pseudonym-generation",
			now,
		),
	).rejects.toMatchObject({ status: 403 });
	expect(
		await ingestVerifiedAuthAnalytics(
			projectId,
			origin,
			payload(id),
			actorId,
			config.pseudonymSecret,
			now,
		),
	).toEqual({ accepted: 1, duplicates: 0 });
	expect(
		await ingestVerifiedAuthAnalytics(
			projectId,
			origin,
			payload(id),
			actorId,
			config.pseudonymSecret,
			now,
		),
	).toEqual({ accepted: 0, duplicates: 1 });
	const stored = await db.query.productAnalyticsEvent.findFirst({
		where: { projectId, eventId: id },
	});
	expect(stored).toMatchObject({
		actorId,
		source: "browser",
		properties: { plan: "starter" },
	});
	expect(stored?.anonymousId).toMatch(/^[a-f0-9]{64}$/);
	expect(
		await ingestVerifiedAuthAnalytics(
			projectId,
			origin,
			payload(randomUUID()),
			actorId,
			config.pseudonymSecret,
			now,
		),
	).toEqual({ accepted: 1, duplicates: 0 });
	await expect(
		ingestVerifiedAuthAnalytics(
			projectId,
			origin,
			payload(randomUUID()),
			actorId,
			config.pseudonymSecret,
			now,
		),
	).rejects.toMatchObject({ status: 429 });
	expect(
		(
			await db.query.productAnalyticsBudget.findFirst({
				where: { projectId, month: now.toISOString().slice(0, 7) },
			})
		)?.events,
	).toBe(2);
});
test("saved event schema versions are immutable under the real configuration lock", async () => {
	const projectId = projectIds[2];
	const changed = configInputSchema.parse({
		...input,
		eventSchemas: [
			{
				name: "checkout.completed",
				version: 1,
				properties: { plan: { type: "number" } },
			},
		],
	});
	await expect(saveAnalyticsConfig(projectId, changed)).rejects.toMatchObject({
		status: 409,
	});
	await expect(
		saveAnalyticsConfig(projectId, { ...input, eventSchemas: [] }),
	).rejects.toMatchObject({ status: 409 });
	const reordered = configInputSchema.parse({
		...input,
		eventSchemas: [
			{
				name: "checkout.completed",
				version: 1,
				properties: {
					apiToken: { type: "string", required: false, redact: false },
					email: { type: "string" },
					plan: { type: "string" },
				},
			},
		],
	});
	await expect(
		saveAnalyticsConfig(projectId, reordered),
	).resolves.toBeUndefined();
	const nextVersion = configInputSchema.parse({
		...reordered,
		eventSchemas: [
			...reordered.eventSchemas,
			{
				name: "checkout.completed",
				version: 2,
				properties: { plan: { type: "number" } },
			},
		],
	});
	await expect(
		saveAnalyticsConfig(projectId, nextVersion),
	).resolves.toBeUndefined();
	expect(
		(await db.query.productAnalyticsConfig.findFirst({ where: { projectId } }))
			?.eventSchemas,
	).toHaveLength(2);
});
async function ingestVerifiedAuthAnalytics(
	projectId: string,
	requestOrigin: string,
	body: unknown,
	actorId: string,
	expectedSecret: string,
	at: Date,
) {
	const current = await db.query.productAnalyticsConfig.findFirst({
		where: { projectId },
	});
	if (!current) {
		throw new Error("Missing test analytics configuration");
	}
	return await ingestVerifiedPinned(
		projectId,
		requestOrigin,
		body,
		actorId,
		expectedSecret,
		current.updatedAt.toISOString(),
		at,
	);
}
test("trusted adapter rejects stale consent/config generation even when the project secret is unchanged", async () => {
	const projectId = projectIds[2];
	const config = await db.query.productAnalyticsConfig.findFirst({
		where: { projectId },
	});
	if (!config) {
		throw new Error("Missing test analytics configuration");
	}
	await saveAnalyticsConfig(projectId, {
		enabled: true,
		authIdentityEnabled: true,
		allowedOrigins: config.allowedOrigins,
		eventSchemas: config.eventSchemas,
		monthlyEventLimit: config.monthlyEventLimit,
		retentionDays: config.retentionDays,
	});
	const active = await db.query.productAnalyticsConfig.findFirst({
		where: { projectId },
	});
	if (!active) {
		throw new Error("Missing active test analytics configuration");
	}
	await expect(
		ingestVerifiedPinned(
			projectId,
			origin,
			payload(randomUUID()),
			`pauth_${"a".repeat(64)}`,
			active.pseudonymSecret,
			new Date(active.updatedAt.getTime() - 1).toISOString(),
			now,
		),
	).rejects.toMatchObject({ status: 403 });
	await expect(
		ingestVerifiedPinned(
			projectId,
			origin,
			payload(randomUUID()),
			`pauth_${"a".repeat(64)}`,
			active.pseudonymSecret,
			active.updatedAt.toISOString(),
			now,
		),
	).rejects.toMatchObject({ status: 429 });
});
async function oversizedHistoryTest() {
	const projectId = `analytics-byte-${randomUUID()}`;
	projectIds.push(projectId);
	await db.insert(project).values({
		id: projectId,
		name: "Synthetic byte-budget project",
		organizationId,
		deploymentUrl: `${projectId}.example.invalid`,
	});
	const properties = Object.fromEntries(
		Array.from({ length: 20 }, (_, i) => [`field${i}`, "a".repeat(256)]),
	);
	const rules = Object.fromEntries(
		Object.keys(properties).map((k) => [k, { type: "string" as const }]),
	);
	await saveAnalyticsConfig(projectId, {
		...input,
		eventSchemas: [
			{ name: "checkout.completed", version: 1, properties: rules },
		],
	});
	for (let offset = 0; offset < 4000; offset += 200) {
		await db.insert(productAnalyticsEvent).values(
			Array.from({ length: 200 }, () => ({
				projectId,
				eventId: randomUUID(),
				name: "checkout.completed",
				version: 1,
				occurredAt: new Date(now.getTime() - 1000),
				receivedAt: now,
				expiresAt: new Date(now.getTime() + 7 * 86400000),
				anonymousId: "a".repeat(64),
				source: "server" as const,
				properties,
				dimensions: {},
			})),
		);
	}
	const sizes = await db.execute<{ storedBytes: string; logicalBytes: string }>(
		sql`SELECT sum(pg_column_size(properties))::text AS "storedBytes",sum(octet_length(properties::text)+512)::text AS "logicalBytes" FROM ${productAnalyticsEvent} WHERE project_id=${projectId}`,
	);
	expect(Number(sizes.rows[0].storedBytes)).toBeLessThan(16 * 1024 * 1024);
	expect(Number(sizes.rows[0].logicalBytes)).toBeGreaterThan(16 * 1024 * 1024);
	await expect(
		postgresAnalyticsStore.read(
			projectId,
			new Date(now.getTime() - 3600000),
			now,
			now,
		),
	).rejects.toMatchObject({ status: 413 });
	expect(
		await postgresAnalyticsStore.read(
			projectId,
			new Date(now.getTime() - 3600000),
			new Date(now.getTime() - 1800000),
			now,
		),
	).toEqual([]);
	expect(
		await postgresAnalyticsStore.read(
			projectId,
			new Date(now.getTime() - 3600000),
			now,
			new Date(now.getTime() + 8 * 86400000),
		),
	).toEqual([]);
	const other = await postgresAnalyticsStore.read(
		projectIds[2],
		new Date(now.getTime() - 3600000),
		now,
		now,
	);
	expect(other).toHaveLength(2);
}
test(
	"query byte admission rejects highly compressed oversized history without truncation or tenant/time/expiry leakage",
	oversizedHistoryTest,
);
async function immutableEventIdentityTest() {
	const projectId = `analytics-identity-${randomUUID()}`;
	projectIds.push(projectId);
	await db.insert(project).values({
		id: projectId,
		name: "Synthetic identity dedup project",
		organizationId,
		deploymentUrl: `${projectId}.example.invalid`,
	});
	await saveAnalyticsConfig(projectId, input);
	const key = await createAnalyticsKey(
		projectId,
		"server",
		"Synthetic replay key",
	);
	const anonymousEventId = randomUUID();
	expect(
		await ingestProductAnalytics(
			key.key,
			undefined,
			payload(anonymousEventId),
			now,
		),
	).toEqual({ accepted: 1, duplicates: 0 });
	await saveAnalyticsConfig(projectId, { ...input, authIdentityEnabled: true });
	const config = await db.query.productAnalyticsConfig.findFirst({
		where: { projectId },
	});
	if (!config) {
		throw new Error("Missing identity fixture configuration");
	}
	const actorId = `pauth_${"b".repeat(64)}`;
	expect(
		await ingestVerifiedAuthAnalytics(
			projectId,
			origin,
			payload(anonymousEventId),
			actorId,
			config.pseudonymSecret,
			now,
		),
	).toEqual({ accepted: 0, duplicates: 1 });
	expect(
		(
			await db.query.productAnalyticsEvent.findFirst({
				where: { projectId, eventId: anonymousEventId },
			})
		)?.actorId,
	).toBeNull();
	const verifiedEventId = randomUUID();
	expect(
		await ingestVerifiedAuthAnalytics(
			projectId,
			origin,
			payload(verifiedEventId),
			actorId,
			config.pseudonymSecret,
			now,
		),
	).toEqual({ accepted: 1, duplicates: 0 });
	expect(
		await ingestProductAnalytics(
			key.key,
			undefined,
			payload(verifiedEventId),
			now,
		),
	).toEqual({ accepted: 0, duplicates: 1 });
	expect(
		await db.query.productAnalyticsEvent.findFirst({
			where: { projectId, eventId: verifiedEventId },
		}),
	).toMatchObject({ actorId, source: "browser" });
}
test(
	"duplicate delivery never upgrades anonymous history or strips an existing verified actor",
	immutableEventIdentityTest,
);

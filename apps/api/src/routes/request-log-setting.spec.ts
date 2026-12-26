import { randomUUID } from "node:crypto";

import { OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";

import { redisClient } from "@meetploy/cache";
import {
	closeDatabase,
	db,
	eq,
	ProjectStatus,
	RequestLogs,
	sql,
	tables,
} from "@meetploy/db";
import {
	REQUEST_LOGS_CHANGE_SECONDS,
	REQUEST_LOGS_SETTING_ID,
	REQUEST_LOGS_SETTLE_SECONDS,
} from "@meetploy/shared";
import { analyticsCorrelationCacheKey } from "@meetploy/tools/analytics-identity";
import { lockProductAnalytics } from "@meetploy/tools/analytics-request-logs";
import {
	createAnalyticsKey,
	ingestProductAnalytics,
	saveAnalyticsConfig,
} from "@meetploy/tools/product-analytics";
import {
	ingestWebAnalyticsBeacon,
	saveWebAnalyticsSite,
	webAnalyticsSiteCacheKey,
} from "@meetploy/tools/web-analytics";

import { projects } from "./projects.js";

import type { ServerTypes } from "@/vars.js";
import type { OrganizationRole } from "@meetploy/db";

// The switch for the installation is one row, so this needs its own database.
const database = await vi.hoisted(async () => {
	const { createThrowawayDatabase } = await import(
		"@meetploy/db/testing/throwaway-database"
	);
	return await createThrowawayDatabase();
});

const organizationId = randomUUID();
const projectId = randomUUID();
const members = {
	owner: randomUUID(),
	admin: randomUUID(),
	developer: randomUUID(),
	viewer: randomUUID(),
	stranger: randomUUID(),
};
type Member = keyof typeof members;

const OFF = { requestLogs: "off", deleteStoredRequestData: "DELETE" };
const FULL = { requestLogs: "full" };

let currentUser: string | undefined;
const app = new OpenAPIHono<ServerTypes>();
app.use("*", async (c, next) => {
	if (currentUser) {
		c.set("user", { id: currentUser } as ServerTypes["Variables"]["user"]);
	}
	await next();
});
app.route("/projects", projects);
app.onError((error, c) =>
	error instanceof HTTPException
		? c.json({ message: error.message }, error.status)
		: c.json({ message: String(error) }, 500),
);

interface Setting {
	requestLogs: string;
	available: boolean;
	appliesAt: string | null;
	changes: {
		oldValue: string;
		newValue: string;
		createdAt: string;
		user: { id: string; name: string } | null;
	}[];
	cleanup: { status: string; rows: number; startedAt: string } | null;
}

async function read(member: Member): Promise<Response> {
	currentUser = members[member];
	return await app.request(`/projects/${projectId}/request-log-setting`);
}

async function change(member: Member, body: unknown): Promise<Response> {
	currentUser = members[member];
	return await app.request(`/projects/${projectId}/request-log-setting`, {
		method: "PATCH",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
}

async function restartCleanup(member: Member): Promise<Response> {
	currentUser = members[member];
	return await app.request(
		`/projects/${projectId}/request-log-setting/restart-cleanup`,
		{ method: "POST" },
	);
}

const cleanup = async () =>
	await db.query.projectRequestLogsCleanup.findFirst({
		where: { projectId: { eq: projectId } },
	});

/** As the worker does. */
async function finishCleanup(): Promise<void> {
	await db
		.update(tables.projectRequestLogsCleanup)
		.set({ completedAt: new Date() });
}

async function stored() {
	const project = await db.query.project.findFirst({
		where: { id: { eq: projectId } },
		columns: { requestLogs: true },
	});
	const changes = await db.query.projectRequestLogsChange.findMany();
	return { requestLogs: project?.requestLogs, changes: changes.length };
}

async function allowOff(enabled: boolean): Promise<void> {
	await db
		.insert(tables.systemSetting)
		.values({ id: REQUEST_LOGS_SETTING_ID, enabled })
		.onConflictDoUpdate({ target: tables.systemSetting.id, set: { enabled } });
}

beforeAll(async () => {
	await db
		.insert(tables.organization)
		.values({ id: organizationId, name: "Fixture" });
	for (const [role, id] of Object.entries(members)) {
		await db
			.insert(tables.user)
			.values({ id, name: role, email: `${id}@example.test` });
		if (role !== "stranger") {
			await db.insert(tables.userOrganization).values({
				userId: id,
				organizationId,
				role: role as OrganizationRole,
			});
		}
	}
	await db.insert(tables.project).values({
		id: projectId,
		name: "fixture",
		organizationId,
		deploymentUrl: projectId,
	});
});

beforeEach(async () => {
	await db.delete(tables.projectRequestLogsChange);
	await db.delete(tables.projectRequestLogsCleanup);
	await db.delete(tables.systemSetting);
	await db
		.update(tables.project)
		.set({ requestLogs: sql`default`, status: ProjectStatus.ACTIVE });
});

afterEach(() => {
	vi.useRealTimers();
});

afterAll(async () => {
	await closeDatabase();
	await database.drop();
});

describe("the request logs setting", () => {
	it("is full for a project that never changed it", async () => {
		const response = await read("viewer");
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			requestLogs: "full",
			available: false,
			analyticsInUse: [],
			appliesAt: null,
			changes: [],
			cleanup: null,
		});
	});

	it("cannot be turned off before an operator allows it", async () => {
		expect((await change("owner", OFF)).status).toBe(409);
		await allowOff(false);
		expect((await change("owner", OFF)).status).toBe(409);
		expect(await stored()).toEqual({ requestLogs: "full", changes: 0 });
	});

	it("can always be turned back to full", async () => {
		await allowOff(true);
		await change("owner", OFF);
		await allowOff(false);
		expect((await change("owner", FULL)).status).toBe(200);
		expect(await stored()).toEqual({ requestLogs: "full", changes: 2 });
	});

	it.each([
		{ requestLogs: "off" },
		{ requestLogs: "off", deleteStoredRequestData: "delete" },
		{ requestLogs: "off", deleteStoredRequestData: true },
		{ requestLogs: "off", confirmation: "DELETE" },
		{ requestLogs: "none", deleteStoredRequestData: "DELETE" },
	])("is not turned off without the confirmation: %o", async (body) => {
		await allowOff(true);
		expect((await change("owner", body)).status).toBe(400);
		expect(await stored()).toEqual({ requestLogs: "full", changes: 0 });
	});

	it.each([
		["developer", 403],
		["viewer", 403],
		["stranger", 404],
	] as const)("cannot be changed by a %s", async (member, status) => {
		await allowOff(true);
		const response = await change(member, OFF);
		expect(response.status).toBe(status);
		expect(await stored()).toEqual({ requestLogs: "full", changes: 0 });
	});

	it("is only shown to members of the organization", async () => {
		expect((await read("stranger")).status).toBe(404);
		currentUser = undefined;
		const response = await app.request(
			`/projects/${projectId}/request-log-setting`,
		);
		expect(response.status).toBe(401);
	});

	it("records every change with its author, and no change twice", async () => {
		await allowOff(true);
		const first = (await (await change("owner", OFF)).json()) as Setting;
		expect(first).toMatchObject({ requestLogs: "off", available: true });
		await change("admin", OFF);
		await change("admin", FULL);

		const setting = (await (await read("viewer")).json()) as Setting;
		expect(setting.requestLogs).toBe("full");
		expect(
			setting.changes.map(({ oldValue, newValue, user }) => [
				oldValue,
				newValue,
				user,
			]),
		).toEqual([
			["off", "full", { id: members.admin, name: "admin" }],
			["full", "off", { id: members.owner, name: "owner" }],
		]);
	});

	it("says until when a change takes effect", async () => {
		await allowOff(true);
		const setting = (await (await change("owner", OFF)).json()) as Setting;
		const changedAt = Date.parse(setting.changes[0].createdAt);
		const appliesAt = changedAt + REQUEST_LOGS_CHANGE_SECONDS * 1000;
		expect(setting.appliesAt).toBe(new Date(appliesAt).toISOString());

		vi.useFakeTimers({ toFake: ["Date"], now: appliesAt + 1 });
		expect(await (await read("owner")).json()).toMatchObject({
			appliesAt: null,
		});
	});

	it("does not change if the change cannot be recorded", async () => {
		await allowOff(true);
		await db.execute(sql`create function refuse() returns trigger
			language plpgsql as $$ begin raise exception 'refused'; end $$`);
		await db.execute(sql`create trigger refuse before insert
			on project_request_logs_change execute function refuse()`);
		try {
			expect((await change("owner", OFF)).status).toBe(500);
		} finally {
			await db.execute(sql`drop function refuse() cascade`);
		}
		expect(await stored()).toEqual({ requestLogs: "full", changes: 0 });
	});

	it("records one change when two people make it at once", async () => {
		await allowOff(true);
		await Promise.all([
			change("owner", OFF),
			change("admin", OFF),
			change("owner", OFF),
		]);
		expect(await stored()).toEqual({ requestLogs: "off", changes: 1 });
	});

	describe("with web and product analytics", () => {
		const userAgent =
			"Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15";
		const productConfig = {
			enabled: true,
			allowedOrigins: ["https://app.example.com"],
			eventSchemas: [{ name: "visit", version: 1, properties: {} }],
			monthlyEventLimit: 1000,
			retentionDays: 30,
		};
		const web = async (enabled: boolean) =>
			await saveWebAnalyticsSite(projectId, { enabled, autoInject: true });
		const visit = async (site: string) =>
			await ingestWebAnalyticsBeacon(redisClient, {
				projectId,
				deploymentId: "deployment",
				host: "app.example.com",
				clientIp: "198.51.100.1",
				userAgent,
				beacon: { v: 1, site, id: randomUUID(), path: "/", nav: "load" },
			});
		const productEvent = async (key: string) =>
			await ingestProductAnalytics(key, undefined, {
				version: 1,
				consent: true,
				events: [
					{
						id: randomUUID(),
						name: "visit",
						version: 1,
						timestamp: new Date().toISOString(),
						anonymousId: randomUUID(),
						properties: {},
					},
				],
			});
		const inUse = async () =>
			((await (await read("viewer")).json()) as { analyticsInUse: string[] })
				.analyticsInUse;

		beforeEach(async () => {
			await db.delete(tables.webAnalyticsSite);
			await db.delete(tables.webAnalyticsEvent);
			await db.delete(tables.productAnalyticsConfig);
			await allowOff(true);
		});

		it("needs a second confirmation, which turns them off too", async () => {
			const site = await web(true);
			await saveAnalyticsConfig(projectId, productConfig);
			const { key } = await createAnalyticsKey(projectId, "server", "key");
			expect(await inUse()).toEqual(["web", "product"]);

			const refused = await change("owner", OFF);
			expect(refused.status).toBe(409);
			expect(await refused.json()).toEqual({
				message: expect.stringMatching(
					/^Web analytics and Product analytics must be turned off/,
				),
			});
			expect(await stored()).toEqual({ requestLogs: "full", changes: 0 });
			expect(await visit(site.siteToken)).toBe("accepted");
			expect(await productEvent(key)).toMatchObject({ accepted: 1 });

			const confirmed = await change("owner", {
				...OFF,
				turnOffAnalytics: true,
			});
			expect(await confirmed.json()).toMatchObject({
				requestLogs: "off",
				analyticsInUse: [],
			});
			expect(await visit(site.siteToken)).toBe("disabled");
			await expect(productEvent(key)).rejects.toMatchObject({ status: 403 });

			await change("owner", FULL);
			expect(await inUse()).toEqual([]);
		});

		it.each([
			["web", "Web analytics must", async () => await web(true)],
			[
				"product",
				"Product analytics must",
				async () => await saveAnalyticsConfig(projectId, productConfig),
			],
		])("names only %s analytics if only those are on", async (...args) => {
			const [kind, message, turnOn] = args;
			await turnOn();
			expect(await inUse()).toEqual([kind]);
			const refused = await change("owner", OFF);
			expect(((await refused.json()) as { message: string }).message).toMatch(
				message,
			);
		});

		it("are refused while request logs are off", async () => {
			await change("owner", OFF);
			await expect(web(true)).rejects.toMatchObject({
				status: 409,
				message: expect.stringContaining("Web analytics stores the time"),
			});
			await expect(
				saveAnalyticsConfig(projectId, productConfig),
			).rejects.toMatchObject({
				status: 409,
				message: expect.stringContaining("Product analytics stores the time"),
			});
			// Other settings can still be saved.
			await web(false);
			await saveAnalyticsConfig(projectId, {
				...productConfig,
				enabled: false,
			});
			await change("owner", FULL);
			await finishCleanup();
			await web(true);
			await saveAnalyticsConfig(projectId, productConfig);
			expect(await inUse()).toEqual(["web", "product"]);
		});

		it("store nothing even if they are still marked as on", async () => {
			const site = await web(true);
			await saveAnalyticsConfig(projectId, productConfig);
			const { key } = await createAnalyticsKey(projectId, "server", "key");
			await db.update(tables.project).set({ requestLogs: RequestLogs.OFF });

			// The key of the rate limit tells the minute.
			const limits = `product-analytics:rate:ingest:${projectId}:*`;
			await redisClient.del("none", ...(await redisClient.keys(limits)));
			expect(await visit(site.siteToken)).toBe("disabled");
			await expect(productEvent(key)).rejects.toMatchObject({ status: 403 });
			expect(await redisClient.keys(limits)).toEqual([]);
			expect(await db.query.webAnalyticsEvent.findMany()).toEqual([]);
			expect(await db.query.productAnalyticsEvent.findMany()).toEqual([]);
		});

		it("are not served from a cache any more", async () => {
			const keys = [
				webAnalyticsSiteCacheKey(projectId),
				analyticsCorrelationCacheKey(projectId),
			];
			await web(true);
			for (const key of keys) {
				await redisClient.set(key, "cached", "EX", 60);
			}
			await change("owner", { ...OFF, turnOffAnalytics: true });
			expect(await redisClient.exists(...keys)).toBe(0);
		});

		it("are turned off after the events that are being stored", async () => {
			await saveAnalyticsConfig(projectId, productConfig);
			const order: string[] = [];
			let changed: Promise<unknown> = Promise.resolve();
			await db.transaction(async (tx) => {
				// As ingesting events does until they are stored.
				await lockProductAnalytics(tx, projectId);
				changed = change("owner", { ...OFF, turnOffAnalytics: true }).then(() =>
					order.push("changed"),
				);
				await new Promise((resolve) => setTimeout(resolve, 200));
				order.push("stored");
			});
			await changed;
			expect(order).toEqual(["stored", "changed"]);
		});

		it("wait for a change of the setting that is not finished", async () => {
			let results: Promise<PromiseSettledResult<unknown>[]> | undefined;
			await db.transaction(async (tx) => {
				await tx
					.update(tables.project)
					.set({ requestLogs: RequestLogs.OFF })
					.where(eq(tables.project.id, projectId));
				results = Promise.allSettled([
					web(true),
					saveAnalyticsConfig(projectId, productConfig),
				]);
				await new Promise((resolve) => setTimeout(resolve, 200));
			});
			expect(await results).toEqual([
				{
					status: "rejected",
					reason: expect.objectContaining({ status: 409 }),
				},
				{
					status: "rejected",
					reason: expect.objectContaining({ status: 409 }),
				},
			]);
			expect(await inUse()).toEqual([]);
		});

		it("are never on together with request logs off, whoever is first", async () => {
			const site = await web(true);
			await saveAnalyticsConfig(projectId, productConfig);
			const { key } = await createAnalyticsKey(projectId, "server", "key");
			for (let round = 0; round < 10; round++) {
				await change("owner", FULL);
				await finishCleanup();
				await web(true);
				await saveAnalyticsConfig(projectId, productConfig);
				const results = await Promise.allSettled([
					visit(site.siteToken),
					productEvent(key),
					web(true),
					change("owner", { ...OFF, turnOffAnalytics: true }),
					saveAnalyticsConfig(projectId, productConfig),
					visit(site.siteToken),
					productEvent(key),
					web(true),
				]);
				for (const result of results) {
					if (result.status === "rejected") {
						expect([403, 409]).toContain(
							(result.reason as { status?: number }).status,
						);
					}
				}
				expect(await inUse()).toEqual([]);
				expect((await stored()).requestLogs).toBe("off");
			}
		});
	});

	describe("deletes what is stored", () => {
		beforeEach(async () => {
			await allowOff(true);
		});

		it("some minutes after request logs were turned off", async () => {
			const before = (await (await read("owner")).json()) as Setting;
			expect(before.cleanup).toBeNull();
			const response = await change("owner", OFF);
			expect(((await response.json()) as Setting).cleanup).toMatchObject({
				status: "waiting",
				rows: 0,
			});
			const { startedAt, runAfter } = (await cleanup())!;
			expect(runAfter.getTime() - startedAt.getTime()).toBe(
				REQUEST_LOGS_SETTLE_SECONDS * 1000,
			);
		});

		it("not at all if the change is refused", async () => {
			await allowOff(false);
			expect((await change("owner", OFF)).status).toBe(409);
			expect(await cleanup()).toBeUndefined();
		});

		it("but nothing that came after request logs were turned on again", async () => {
			await change("owner", OFF);
			await db
				.update(tables.projectRequestLogsCleanup)
				.set({ step: "console-lines", rows: 5 });
			const turnedOn = Date.now();
			await change("owner", FULL);
			const open = (await cleanup())!;
			expect(open).toMatchObject({ step: "console-lines", completedAt: null });
			expect(open.before!.getTime()).toBeGreaterThanOrEqual(turnedOn);

			await change("owner", OFF);
			expect(await cleanup()).toMatchObject({
				before: null,
				step: null,
				rows: 0,
			});
		});

		it("again when an owner or admin asks for it", async () => {
			await change("owner", OFF);
			const completedAt = new Date();
			await db
				.update(tables.projectRequestLogsCleanup)
				.set({ completedAt, rows: 5 });
			for (const member of ["developer", "viewer", "stranger"] as const) {
				expect((await restartCleanup(member)).status).toBeGreaterThanOrEqual(
					403,
				);
			}
			expect((await cleanup())?.completedAt).toEqual(completedAt);
			for (const member of ["owner", "admin"] as const) {
				await db
					.update(tables.projectRequestLogsCleanup)
					.set({ completedAt, rows: 5 });
				const response = await restartCleanup(member);
				expect(response.status).toBe(200);
				expect(((await response.json()) as Setting).cleanup).toMatchObject({
					status: "waiting",
					rows: 0,
				});
			}
			await change("owner", FULL);
			expect((await restartCleanup("owner")).status).toBe(409);
		});

		it("before analytics can be turned on", async () => {
			await change("owner", OFF);
			await change("owner", FULL);
			const web = async () =>
				await saveWebAnalyticsSite(projectId, {
					enabled: true,
					autoInject: true,
				});
			await expect(web()).rejects.toThrow("is deleted");
			await finishCleanup();
			await web();
			await db.delete(tables.webAnalyticsSite);
		});
	});

	it("is gone with a deleted project", async () => {
		await allowOff(true);
		await db
			.update(tables.project)
			.set({ status: ProjectStatus.DELETED })
			.where(eq(tables.project.id, projectId));
		expect((await read("owner")).status).toBe(404);
		expect((await change("owner", OFF)).status).toBe(404);
	});
});

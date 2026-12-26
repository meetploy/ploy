import { randomUUID } from "node:crypto";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";

import { app } from "@/index.js";
import { dbService } from "@/services/db.js";

import { redisClient } from "@meetploy/cache";
import {
	db,
	EmailAccessStatus,
	EmailDomainKind,
	EmailDomainStatus,
	eq,
	RepositoryProvider,
	RequestLogs,
	tables,
} from "@meetploy/db";
import { exactColumns } from "@meetploy/db/testing/exact-columns";
import { logger } from "@meetploy/logger";
import { AUTH_HOOK_HEADER, REQUEST_LOGS_HEADER } from "@meetploy/shared";
import { processAuthHookDeliveries, sendAuthAfterHook } from "@meetploy/tools";

// Ploy Auth as it runs, against Postgres and Redis. Only the database of the
// app and everything outside Ploy are replaced.

const { databases } = vi.hoisted(() => ({
	databases: new Map<string, DatabaseSync>(),
}));

vi.mock("@/services/db.js", () => {
	const open = (id: string) => {
		const database = databases.get(id) ?? new DatabaseSync(":memory:");
		databases.set(id, database);
		return database;
	};
	return {
		dbService: {
			query: (id: string, sql: string, params: SQLInputValue[] = []) =>
				Promise.resolve(
					open(id)
						.prepare(sql)
						.all(...params),
				),
			execute: (id: string, sql: string, params: SQLInputValue[] = []) => {
				open(id)
					.prepare(sql)
					.run(...params);
				return Promise.resolve();
			},
			exec: (id: string, sql: string) => {
				open(id).exec(sql);
				return Promise.resolve();
			},
		},
	};
});

const suffix = randomUUID().slice(0, 8);
const organizationId = `auth-logs-${suffix}`;
const projectOf = (requestLogs: RequestLogs) => `auth-${requestLogs}-${suffix}`;
const OFF = projectOf(RequestLogs.OFF);
const FULL = projectOf(RequestLogs.FULL);
const deploymentOf = (projectId: string) => `${projectId}-deployment`;

/**
 * An address for each test. It is not from a range for examples, because Ploy
 * asks nobody about those.
 */
let ip = "";
const publicAddress = () =>
	`81.2.${String(Math.floor(Math.random() * 250))}.${String(1 + Math.floor(Math.random() * 250))}`;
const addresses: string[] = [];
/** What was sent to others: the hooks of the app and services outside Ploy. */
let sent: { url: string; body: string }[] = [];
/** Hooks of what already happened fail; those that decide still answer. */
let afterHooksFail = false;
/** Hooks of what already happened do not answer before this resolves. */
let afterHooksWait: Promise<void> | undefined;

const sentTo = (part: string) => sent.filter(({ url }) => url.includes(part));
const hookEvents = () =>
	sentTo("auth-hook").map(
		({ body }) =>
			(JSON.parse(body) as { event: { ip: unknown; occurredAt: string } })
				.event,
	);

/** Times in what is stored or sent that are not a full hour. */
const exactTimes = (value: unknown) =>
	(JSON.stringify(value).match(/\dT\d\d:\d\d:[\d.]+Z/g) ?? []).filter(
		(time) => !time.endsWith(":00:00.000Z"),
	);

async function redisKeys(): Promise<string[]> {
	return await redisClient.keys(`*${suffix}*`);
}

beforeAll(async () => {
	vi.stubEnv("AUTH_TURNSTILE_SITE_KEY", "site");
	vi.stubEnv("AUTH_TURNSTILE_SECRET_KEY", "secret");
	vi.stubEnv("AUTH_TURNSTILE_PROJECT_IDS", "*");
	vi.stubEnv("ABUSE_IPDB_API_KEY", "key");
	vi.stubGlobal("fetch", (input: string | URL, init?: RequestInit) => {
		const url = String(input);
		const body = init?.body;
		sent.push({
			url,
			body:
				typeof body === "string"
					? body
					: body instanceof URLSearchParams
						? body.toString()
						: "",
		});
		if (url.includes("auth-hook")) {
			const name = new Headers(init?.headers).get(AUTH_HOOK_HEADER) ?? "";
			const after = name.startsWith("after");
			return (
				after && afterHooksWait ? afterHooksWait : Promise.resolve()
			).then(() =>
				after && afterHooksFail
					? Response.json({ success: false }, { status: 500 })
					: Response.json({ success: true }),
			);
		}
		return Promise.resolve(Response.json({ success: true, data: {} }));
	});
	await db
		.insert(tables.organization)
		.values({ id: organizationId, name: "Auth logs" });
	await db
		.insert(tables.user)
		.values({ id: organizationId, email: `${suffix}@example.com` });
	await db.insert(tables.repository).values({
		userId: organizationId,
		id: `${organizationId}-repository`,
		organizationId,
		name: "app",
		fullName: `auth/${suffix}`,
		url: "https://git.example.com/app",
		cloneUrl: "https://git.example.com/app.git",
		provider: RepositoryProvider.GITHUB,
		githubId: 1 + Math.floor(Math.random() * 1_000_000_000),
		defaultBranch: "main",
	});
	for (const requestLogs of [RequestLogs.OFF, RequestLogs.FULL]) {
		const id = projectOf(requestLogs);
		await db.insert(tables.project).values({
			id,
			name: "Auth logs",
			organizationId,
			repositoryId: `${organizationId}-repository`,
			deploymentUrl: id,
			requestLogs,
		});
		await db.insert(tables.deployment).values({
			id: deploymentOf(id),
			projectId: id,
			commitSha: "abc123",
			branch: "main",
			url: id,
		});
		await db
			.insert(tables.database)
			.values({ id: `${id}-db`, name: id, organizationId });
		await db.insert(tables.projectAuthBinding).values({
			projectId: id,
			databaseId: `${id}-db`,
			bindingName: "AUTH_DB",
			jwtSecret: "secret",
			schemaReady: true,
			hooksEnabled: true,
			blockAbusiveIps: true,
			blockDisposableEmails: false,
		});
		await db.insert(tables.productAnalyticsConfig).values({
			projectId: id,
			enabled: true,
			authIdentityEnabled: true,
			allowedOrigins: ["https://app.example.com"],
			pseudonymSecret: "secret",
		});
	}
});

beforeEach(() => {
	ip = publicAddress();
	addresses.push(`abuse_ip:${ip}`);
	sent = [];
	afterHooksFail = false;
	afterHooksWait = undefined;
	vi.restoreAllMocks();
});

afterAll(async () => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	await db
		.delete(tables.organization)
		.where(eq(tables.organization.id, organizationId));
	await db.delete(tables.user).where(eq(tables.user.id, organizationId));
	await redisClient.del(...addresses, ...(await redisKeys()));
});

async function auth(
	projectId: string,
	path: string,
	body: object,
	/** What the handler says, which can lag behind the setting. */
	saysOff = projectId === OFF,
): Promise<Response> {
	return await app.request(
		`/runtime/${projectId}/${deploymentOf(projectId)}/auth/${path}`,
		{
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				// A native app has none.
				...(path === "token" || "transport" in body
					? {}
					: { Origin: "https://app.example.com" }),
				"X-Ploy-Public-Origin": "https://app.example.com",
				"X-Ploy-Client-Ip": ip,
				...(saysOff ? { [REQUEST_LOGS_HEADER]: "off" } : {}),
			},
			body: JSON.stringify({ turnstileToken: "token", ...body }),
		},
	);
}

async function signUp(projectId: string, saysOff?: boolean): Promise<string> {
	const email = `${randomUUID()}@example.com`;
	const response = await auth(
		projectId,
		"signup",
		{ email, password: "password123" },
		saysOff,
	);
	expect(response.status).toBe(200);
	return email;
}

/** Reads the lines as they are written, with what a request does not name cut. */
function warnings(): () => string {
	const { unbound } = logger as unknown as {
		unbound: Record<string, (...args: unknown[]) => void>;
	};
	const warn = vi.spyOn(unbound, "warn").mockImplementation(() => undefined);
	return () => JSON.stringify(warn.mock.calls);
}

async function deliveries(projectId: string) {
	return await db.query.authHookDelivery.findMany({ where: { projectId } });
}

/** The events of a sign-up whose first delivery failed. */
async function failedOnce(projectId: string) {
	afterHooksFail = true;
	await signUp(projectId);
	return await vi.waitFor(async () => {
		const rows = await deliveries(projectId);
		expect(rows.map((row) => row.error === null)).toEqual([false, false]);
		return rows;
	});
}

async function makeDue(projectId: string, attempts?: number): Promise<void> {
	await db
		.update(tables.authHookDelivery)
		.set({ nextAttemptAt: new Date(Date.now() - 1000), attempts })
		.where(eq(tables.authHookDelivery.projectId, projectId));
}

test("the address of a caller is neither stored nor sent with request logs off", async () => {
	const email = await signUp(OFF);
	await auth(OFF, "signin", { email, password: "password123" });
	await vi.waitFor(() => {
		expect(hookEvents().length).toBeGreaterThanOrEqual(4);
	});

	expect(sentTo("siteverify")).not.toEqual([]);
	expect(sentTo("abuseipdb")).toEqual([]);
	expect(JSON.stringify(sent)).not.toContain(ip);
	for (const event of hookEvents()) {
		expect(event.ip).toBeNull();
		expect(event.occurredAt).toMatch(/T\d\d:00:00\.000Z$/);
		expect(exactTimes(event)).toEqual([]);
	}

	const keys = await redisKeys();
	expect(keys).toEqual([`ploy-auth:turnstile-active:${deploymentOf(OFF)}`]);
	expect(await redisClient.keys(`*${ip}*`)).toEqual([]);
	// Its end tells no more than the hour either.
	const end = Date.now() + (await redisClient.pttl(keys[0]));
	expect(Math.abs(end - Math.round(end / 3_600_000) * 3_600_000)).toBeLessThan(
		1500,
	);
});

/** The project's own tables of Ploy Auth. */
async function authTables(projectId: string): Promise<unknown[]> {
	const tables = [
		"users",
		"sessions",
		"identities",
		"passkeys",
		"tokens",
		"refresh_tokens",
	];
	return await Promise.all(
		tables.map((table) =>
			dbService.query(`${projectId}-db`, `SELECT * FROM ploy_${table}`),
		),
	);
}

test("the tables of a project hold no exact time with request logs off", async () => {
	for (const projectId of [OFF, FULL]) {
		const email = await signUp(projectId);
		const signin = await auth(projectId, "signin", {
			email,
			password: "password123",
			transport: "token",
		});
		expect(signin.status).toBe(200);
		const { session } = (await signin.json()) as {
			session: { refreshToken: string };
		};
		const refresh = async () => {
			const response = await auth(projectId, "token", {
				grant_type: "refresh_token",
				refresh_token: session.refreshToken,
			});
			expect(response.status).toBe(200);
			return await response.json();
		};
		expect(await refresh()).toEqual(await refresh());

		const marks = (await redisKeys()).filter(
			(key) => key.includes(projectId) && key.includes(":mark:refresh:"),
		);
		if (projectId === OFF) {
			expect(exactTimes(await authTables(projectId))).toEqual([]);
			expect(marks).toHaveLength(1);
			expect(await redisClient.pttl(marks[0])).toBeLessThanOrEqual(10_000);
		} else {
			expect(exactTimes(await authTables(projectId))).not.toEqual([]);
			expect(marks).toEqual([]);
		}
	}
});

test("both stay as they were for another project", async () => {
	await signUp(FULL);
	await vi.waitFor(() => {
		expect(hookEvents().length).toBeGreaterThanOrEqual(2);
	});
	expect(sentTo("siteverify")[0].body).toContain(`remoteip=${ip}`);
	expect(sentTo("abuseipdb")[0].url).toContain(ip);
	expect(hookEvents().map((event) => event.ip)).toContain(ip);
	expect(await redisKeys()).toContain(
		`ploy-auth:${FULL}:credentialPerIp:${ip}`,
	);
});

test("a caller is still limited with request logs off", async () => {
	const statuses: number[] = [];
	for (let attempt = 0; attempt < 31; attempt++) {
		const response = await auth(OFF, "signin", {
			email: `${randomUUID()}@example.com`,
			password: "password123",
		});
		statuses.push(response.status);
	}
	expect(statuses.slice(0, 30)).not.toContain(429);
	expect(statuses[30]).toBe(429);
	expect(await redisKeys()).not.toContain(
		`ploy-auth:${OFF}:credentialPerIp:${ip}`,
	);

	ip = publicAddress();
	expect(
		(await auth(OFF, "signin", { email: "a@example.com", password: "x" }))
			.status,
	).not.toBe(429);
});

test("a caller cannot be tied to analytics with request logs off", async () => {
	for (const [projectId, message] of [
		[OFF, "identity is disabled"],
		[FULL, "consent is required"],
	]) {
		const response = await auth(projectId, "analytics/consent", {});
		expect(await response.text()).toContain(message);
	}
});

test("an event that waits has one exact time, and none once it failed", async () => {
	const lines = warnings();
	const events = await failedOnce(OFF);
	expect(lines()).toContain("Auth hook failed");
	expect(lines()).not.toMatch(
		new RegExp([suffix, ip, ...events.map(({ id }) => id)].join("|")),
	);
	for (const waiting of events) {
		expect(exactColumns(waiting)).toEqual(["nextAttemptAt"]);
		expect(exactTimes(waiting.event)).toEqual([]);
		expect(JSON.stringify(waiting.event)).not.toContain(ip);
	}

	await makeDue(OFF, 9);
	await processAuthHookDeliveries();
	for (const failed of await deliveries(OFF)) {
		expect(failed).toMatchObject({ attempts: 10, nextAttemptAt: null });
		expect(failed.failedAt).not.toBeNull();
		expect(exactColumns(failed)).toEqual([]);
	}
});

test("an event that the dashboard's API sends is cut from the start", async () => {
	const lines = warnings();
	const id = randomUUID();
	let answer = () => {};
	afterHooksFail = true;
	afterHooksWait = new Promise((resolve) => {
		answer = resolve;
	});
	const time = new Date().toISOString();
	const delivery = sendAuthAfterHook(
		{
			projectId: OFF,
			deploymentId: deploymentOf(OFF),
			host: OFF,
			anonymous: true,
		},
		"afterEmailVerified",
		{ id, occurredAt: time, ip, user: { createdAt: time, updatedAt: time } },
	);
	const find = async () =>
		await db.query.authHookDelivery.findFirst({ where: { id } });
	// The process could stop here.
	const waiting = await vi.waitFor(async () => {
		const row = await find();
		expect(row).toBeDefined();
		return row!;
	});
	expect(exactColumns(waiting)).toEqual(["nextAttemptAt"]);
	expect(exactTimes(waiting.event)).toEqual([]);
	answer();
	await delivery;
	expect((await find())?.error).toContain("500");
	expect(lines()).toContain("Auth hook failed");
	expect(lines()).not.toMatch(new RegExp([suffix, id].join("|")));
	await db
		.delete(tables.authHookDelivery)
		.where(eq(tables.authHookDelivery.id, id));
});

test("an event stored before request logs were turned off is cut with its next attempt", async () => {
	for (const named of await failedOnce(FULL)) {
		expect(exactColumns(named)).toEqual(["createdAt", "nextAttemptAt"]);
		expect(exactTimes(named.event).length).toBeGreaterThan(1);
		expect(JSON.stringify(named.event)).toContain(ip);
	}

	await db
		.update(tables.project)
		.set({ requestLogs: RequestLogs.OFF })
		.where(eq(tables.project.id, FULL));
	sent = [];
	await makeDue(FULL);
	await processAuthHookDeliveries();
	await db
		.update(tables.project)
		.set({ requestLogs: RequestLogs.FULL })
		.where(eq(tables.project.id, FULL));
	expect(hookEvents()).toMatchObject([{ ip: null }, { ip: null }]);
	for (const cut of await deliveries(FULL)) {
		expect(exactColumns(cut)).toEqual(["nextAttemptAt"]);
		expect(exactTimes(cut.event)).toEqual([]);
		expect(JSON.stringify(cut.event)).not.toContain(ip);
	}
});

test("a handler that has not noticed the change yet stores nothing either", async () => {
	await signUp(OFF, false);
	expect(JSON.stringify(sent)).not.toContain(ip);
	expect(await redisClient.keys(`*${ip}*`)).toEqual([]);
});

test("the handler that cannot read the setting is believed", async () => {
	await signUp(FULL, true);
	expect(JSON.stringify(sent)).not.toContain(ip);
	expect(await redisClient.keys(`*${ip}*`)).toEqual([]);
});

test("a code can be guessed as often as before, counted without its owner", async () => {
	const inOrganization = { organizationId };
	await db.insert(tables.emailAccess).values({
		...inOrganization,
		status: EmailAccessStatus.APPROVED,
		useCase: "Auth emails",
	});
	await db.insert(tables.emailDomain).values({
		...inOrganization,
		domain: `${suffix}.ploy.email`,
		kind: EmailDomainKind.PLATFORM,
		status: EmailDomainStatus.VERIFIED,
	});
	await db
		.update(tables.projectAuthBinding)
		.set({ emailCodeEnabled: true })
		.where(eq(tables.projectAuthBinding.projectId, OFF));
	const id = randomUUID();
	const expiresAt = Date.now() + 120_000;
	await dbService.execute(
		`${OFF}-db`,
		"INSERT INTO ploy_tokens (id, purpose, email, token_hash, expires_at, created_at) VALUES (?, 'email_code', 'code@example.com', 'x', ?, ?)",
		[id, new Date(expiresAt).toISOString(), new Date().toISOString()],
	);
	const guess = async () => {
		const response = await auth(OFF, "email-code/verify", {
			email: "code@example.com",
			code: "123456",
		});
		return ((await response.json()) as { code: string }).code;
	};
	for (let attempt = 0; attempt < 5; attempt++) {
		expect(await guess()).toBe("invalid_code");
	}
	const key = `ploy-auth:${OFF}:emailCodeAttempt:${id}`;
	expect(await redisClient.get(key)).toBe("5");
	// It says no more than the code itself, and ends with it.
	const end = Date.now() + (await redisClient.pttl(key));
	expect(Math.abs(end - expiresAt)).toBeLessThan(3000);
	expect(await guess()).toBe("too_many_attempts");
});

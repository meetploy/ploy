import { createHmac, randomUUID } from "node:crypto";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";

import { app } from "@/index.js";

import { redisClient } from "@meetploy/cache";
import { db, eq, RepositoryProvider, RequestLogs, tables } from "@meetploy/db";
import { AUTH_HOOK_HEADER, REQUEST_LOGS_HEADER } from "@meetploy/shared";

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

const sentTo = (part: string) => sent.filter(({ url }) => url.includes(part));
const hookEvents = () =>
	sentTo("auth-hook").map(
		({ body }) => (JSON.parse(body) as { event: { ip: unknown } }).event,
	);

const hashed = (value: string) =>
	createHmac("sha256", "secret").update(value).digest("hex");
/** The keys under which the limits of the current address are counted. */
const hashedKeys = () =>
	["credentialPerIp"].map(
		(name) => `ploy-auth:${hashed(`ploy-auth:${OFF}:${name}:${hashed(ip)}`)}`,
	);
/** Sign-ins are counted per project in the background, without the address. */
const isSignInCount = (key: string) =>
	key.startsWith("ploy-auth:sign-in-counts:");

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
			return Promise.resolve(
				name.startsWith("after") && afterHooksFail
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
				Origin: "https://app.example.com",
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

test("the address of a caller is neither stored nor sent with request logs off", async () => {
	afterHooksFail = true;
	const email = await signUp(OFF);
	await auth(OFF, "signin", { email, password: "password123" });
	const stored = await vi.waitFor(async () => {
		const rows = await db.query.authHookDelivery.findMany({
			where: { projectId: OFF },
		});
		expect(rows.length).toBeGreaterThanOrEqual(3);
		return rows;
	});

	expect(JSON.stringify(stored)).not.toContain(ip);
	expect(sentTo("siteverify")).not.toEqual([]);
	expect(sentTo("abuseipdb")).toEqual([]);
	expect(JSON.stringify(sent)).not.toContain(ip);
	expect(hookEvents().map((event) => event.ip)).toEqual(
		hookEvents().map(() => null),
	);
	expect(await redisClient.keys(`*${ip}*`)).toEqual([]);
	expect((await redisKeys()).filter((key) => !isSignInCount(key))).toEqual([
		`ploy-auth:turnstile-active:${deploymentOf(OFF)}`,
	]);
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
		`ploy-auth:${FULL}:credentialPerIp:${hashed(ip)}`,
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
	const [key] = hashedKeys();
	expect(await redisClient.get(key)).toBe("31");
	expect(await redisClient.pttl(key)).toBeGreaterThan(0);
	const counts = await vi.waitFor(async () => {
		const keys = (await redisKeys()).filter(isSignInCount);
		expect(keys.some((name) => name.endsWith(":failed-emails"))).toBe(true);
		return keys;
	});
	expect(counts.filter((name) => name.endsWith(":failed-addresses"))).toEqual(
		[],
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

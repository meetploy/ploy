import { randomInt } from "node:crypto";
import { once } from "node:events";
import { request, type IncomingMessage } from "node:http";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { APP } from "./app.js";
import {
	allKeys,
	allProjectRows,
	allRows,
	type Entry,
	findTexts,
} from "./search.js";
import { CLIENT_IP_HEADER, SERVICES, startStack, type Stack } from "./stack.js";
import { changeRequestLogSetting } from "../../apps/api/src/services/request-log-setting.js";
import {
	closeRedisClient,
	redisClient,
} from "../../packages/cache/src/index.js";
import {
	closeDatabase,
	db,
	eq,
	RequestLogs,
	sql,
	type SQL,
	tables,
} from "../../packages/db/src/index.js";
import { REQUEST_LOGS_SETTING_ID } from "../../packages/shared/src/index.js";
import { authSchemaSql } from "../../packages/tools/src/auth/schema.js";
import {
	setupTestDatabase,
	type TestDatabaseConfig,
} from "../setup/e2e-utils.js";

/**
 * Sends the same traffic to a project twice, with full request logs and after
 * they were turned off, and searches everything that is stored or written.
 */

const database = await vi.hoisted(async () => {
	process.env.ENCRYPTION_KEY = "0".repeat(64);
	const { createThrowawayDatabase } = await import(
		"../../packages/db/src/testing/throwaway-database.js"
	);
	return await createThrowawayDatabase();
});

/** The npm build of the runtime has no CPU limits. CI runs the one we ship. */
const HAS_CPU_LIMIT = Boolean(process.env.WORKERD_BIN);
const PRICE_PER_CPU_MS = 0.00001;
const PASSWORD = "secret-password";
const NEW_STREAM = "request-logs-search:a-new-stream";

const organizationId = "organization-search";
const neighbor: TestDatabaseConfig = {
	organizationId,
	projectId: "project-neighbor",
	deploymentId: "deployment-neighbor",
	deploymentUrl: "neighbor-search",
	deploymentBaseUrl: "http://neighbor-search.ploy.localtest.me",
};
const config: TestDatabaseConfig = {
	organizationId,
	projectId: "project-search",
	deploymentId: "deployment-search",
	deploymentUrl: "search",
	deploymentBaseUrl: "http://search.ploy.localtest.me",
	dbBindings: [{ bindingName: "DB", databaseName: "data" }],
	queueBindings: [{ bindingName: "QUEUE", queueName: "queue" }],
	workflowBindings: [{ bindingName: "FLOW", workflowName: "flow" }],
	stateBindings: [{ bindingName: "STATE", stateName: "state" }],
	cacheBindings: [{ bindingName: "CACHE", cacheName: "cache" }],
	fileStorageBindings: [{ bindingName: "FILES", fsName: "files" }],
	timerBindings: [{ bindingName: "TIMER", timerName: "timer" }],
	authBinding: { bindingName: "AUTH" },
	ai: true,
};

type Name = "full" | "off";

/** A new address and email each time, as sign-in limits outlast a run. */
const RUN = randomInt(1, 250 * 250);

/** Everything a caller brings. */
const callerOf = (name: Name) => ({
	ip: `198.${name === "off" ? 18 : 19}.${Math.floor(RUN / 250)}.${RUN % 250}`,
	userAgent: `SecretBrowser-${name}/7.1`,
	path: `/secret-path-${name}`,
	query: `token=secret-query-${name}`,
	referer: `https://secret-referer-${name}.example.test/page`,
	cookie: `session=secret-cookie-${name}`,
	trace: `secret-trace-${name}-0123456789`,
	email: `secret-mail-${name}-${RUN}@example.com`,
});

let stack: Stack;

async function call(name: Name, path: string, body?: unknown) {
	const caller = callerOf(name);
	const outgoing = request({
		host: "127.0.0.1",
		port: stack.handlerPort,
		path,
		method: body ? "POST" : "GET",
		headers: {
			Host: new URL(config.deploymentBaseUrl).host,
			[CLIENT_IP_HEADER]: caller.ip,
			"User-Agent": caller.userAgent,
			Referer: caller.referer,
			Cookie: caller.cookie,
			"X-Trace-Id": caller.trace,
			...(body ? { "Content-Type": "application/json" } : {}),
		},
	});
	outgoing.end(body ? JSON.stringify(body) : undefined);
	const [response] = (await once(outgoing, "response")) as [IncomingMessage];
	response.resume();
	await once(response, "end");
	return {
		status: response.statusCode,
		requestLogs: response.headers["x-ploy-request-logs"],
		id: String(response.headers["x-request-id"] ?? ""),
	};
}

/** Uses everything once. Returns the ids of the requests. */
async function useEverything(name: Name): Promise<string[]> {
	const at = new Date(Date.now() + 3000);
	await db.insert(tables.projectCronBinding).values({
		id: `cron-search-${name}`,
		projectId: config.projectId,
		bindingName: `CRON_${name.toUpperCase()}`,
		cronExpression: `${at.getUTCSeconds()} ${at.getUTCMinutes()} ${at.getUTCHours()} * * *`,
	});
	const { path, query, email } = callerOf(name);
	const ids: string[] = [];
	const visit = async (status: number, target: string, body?: unknown) => {
		const answer = await call(name, target, body);
		expect({ target, status: answer.status }).toEqual({ target, status });
		ids.push(answer.id);
	};
	const page = `${path}?${query}`;
	await visit(200, page);
	await visit(404, `/missing${page}`);
	await visit(500, `/broken${page}`);
	await visit(500, `/throw${page}`);
	if (HAS_CPU_LIMIT) {
		await visit(503, `/burn${page}`);
	}
	for (const use of [
		"log",
		"service",
		"queue",
		"workflow",
		"timer",
		"storage",
		"ai",
	]) {
		await visit(200, `${page}&use=${use}`);
	}
	await visit(200, "/_ploy/auth/signup", { email, password: PASSWORD });
	await visit(200, "/_ploy/auth/signin", { email, password: PASSWORD });
	await visit(401, "/_ploy/auth/signin", {
		email,
		password: `${PASSWORD}-wrong`,
	});
	return ids.filter(Boolean);
}

async function valuesOf(...queries: SQL[]): Promise<(string | null)[]> {
	const { rows } = await db.execute<{ all: (string | null)[] }>(
		sql`select array[${sql.join(
			queries.map((query) => sql`(${query})::text`),
			sql`, `,
		)}] as "all"`,
	);
	return rows[0].all;
}

/** Waits until all work of the requests ended and is paid for. */
async function waitForWork(rounds: number): Promise<void> {
	const all = (status: string) => Array(rounds).fill(status).join(" ");
	await vi.waitFor(
		async () => {
			expect(
				await valuesOf(
					sql`select string_agg(status::text, ' ') from queue_message`,
					sql`select string_agg(status::text, ' ') from timer_entry`,
					sql`select string_agg(status::text, ' ') from workflow_execution`,
					sql`select string_agg(status::text, ' ') from cron_execution`,
				),
			).toEqual(["acknowledged", "fired", "completed", "completed"].map(all));
		},
		{ timeout: 40_000, interval: 250 },
	);
	let credits: (string | null)[] = [];
	await vi.waitFor(
		async () => {
			const before = credits;
			credits = await valuesOf(
				sql`select credits from organization where id = ${organizationId}`,
				sql`select count(*) from live_log where billed_at is null`,
				sql`select count(*) from request_log where billed_at is null`,
				sql`select count(*) from db_usage_log where billed_at is null`,
				sql`select count(*) from internal_usage_log where billed_at is null`,
			);
			expect(credits.slice(1)).toEqual(["0", "0", "0", "0"]);
			// Longer than a round of the billing job.
			expect(credits).toEqual(before);
		},
		{ timeout: 120_000, interval: 7000 },
	);
}

/** What was spent without the CPU time, which differs every time. */
async function spent(): Promise<number> {
	const organization = await db.query.organization.findFirst({
		where: { id: organizationId },
		columns: { credits: true, usageCpuMs: true },
	});
	return -(
		Number(organization?.credits) +
		Number(organization?.usageCpuMs) * PRICE_PER_CPU_MS
	);
}

/** How often each kind of work ran, and how many lines it logged. */
async function ran(): Promise<Record<string, number>> {
	const { rows } = await db.execute<{ kind: string; count: number }>(
		sql`select kind, sum(count)::int as count from (
			select coalesce(trigger::text, 'request') as kind, 1 as count from request_log
			union all select kind, requests from request_counter_hourly
			union all select 'line', 1 from live_log
		) work group by kind`,
	);
	return Object.fromEntries(rows.map(({ kind, count }) => [kind, count]));
}

const storedRows = async (): Promise<Entry[]> => [
	...(await allRows()),
	...(await allProjectRows(stack.dbUrl, await stack.databases())),
];

const output = (): Entry[] =>
	SERVICES.map((name) => ({
		place: `output ${name}`,
		text: stack.output(name),
	}));

/** Every place that has one of the texts, and which. */
const find = (entries: Entry[], texts: string[]) =>
	entries
		.map(({ place, text }) => ({ place, text, found: findTexts(text, texts) }))
		.filter(({ found }) => found.length > 0);

/** Rows that go on after the change: sums, balances, locks and the state of a job. */
const CHANGING =
	/^public\.(organization|project|lock|analytics_cursor|project_analytics_hourly|request_counter_hourly)$/;

let ids: string[];
let laterIds: string[];
let withFull: Entry[];
let rowsBefore: Entry[];
let rowsAfter: Entry[];
let keysAfter: Entry[];
let priceWithFull: number;
let priceWithOff: number;
let ranWithFull: Record<string, number>;
let ranWithOff: Record<string, number>;

beforeAll(async () => {
	stack = await startStack({ worker: APP, cpuLimitMs: 100 });
	await setupTestDatabase(neighbor);
	await setupTestDatabase(config);
	const userId = "user-search";
	await db
		.insert(tables.user)
		.values({ id: userId, name: "Test User", email: "search@example.test" });
	await db
		.insert(tables.systemSetting)
		.values({ id: REQUEST_LOGS_SETTING_ID, enabled: true });
	await db
		.update(tables.organization)
		.set({ credits: "10" })
		.where(eq(tables.organization.id, organizationId));
	await db.insert(tables.projectServiceBinding).values({
		projectId: config.projectId,
		targetProjectId: neighbor.projectId,
		bindingName: "TARGET",
	});
	const schema = await fetch(stack.dbUrl, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			databaseId: config.authBinding?.databaseId,
			method: "exec",
			query: authSchemaSql(),
		}),
	});
	expect(schema.status).toBe(200);

	const atStart = await spent();
	ids = await useEverything("full");
	await waitForWork(1);
	priceWithFull = (await spent()) - atStart;
	ranWithFull = await ran();
	const { ip } = callerOf("full");
	await db.execute(sql`create table a_new_table (value jsonb)`);
	await db.execute(
		sql`insert into a_new_table values (${JSON.stringify({ ip })}::jsonb)`,
	);
	const otherRedis = redisClient.duplicate({ db: 11 });
	await otherRedis.xadd(NEW_STREAM, "*", "ip", ip);
	await otherRedis.expire(NEW_STREAM, 60);
	otherRedis.disconnect();
	withFull = [...(await storedRows()), ...(await allKeys()), ...output()];

	await changeRequestLogSetting({
		projectId: config.projectId,
		userId,
		requestLogs: RequestLogs.OFF,
	});
	await vi.waitFor(
		async () => {
			expect((await call("full", "/")).requestLogs).toBe("off");
		},
		{ timeout: 40_000, interval: 1000 },
	);
	await waitForWork(1);
	rowsBefore = await storedRows();
	const beforeOff = await spent();
	const ranBefore = await ran();
	laterIds = await useEverything("off");
	await waitForWork(2);
	priceWithOff = (await spent()) - beforeOff;
	ranWithOff = Object.fromEntries(
		Object.entries(await ran()).map(([kind, count]) => [
			kind,
			count - (ranBefore[kind] ?? 0),
		]),
	);
	rowsAfter = await storedRows();
	keysAfter = await allKeys();
}, 400_000);

afterAll(async () => {
	await stack.stop();
	await closeDatabase();
	await closeRedisClient();
	await database.drop();
}, 60_000);

describe("with full request logs", () => {
	it("a caller is found, so the search can find one", () => {
		// Ploy never stores a cookie or a query.
		const { cookie: _, query: __, ...stored } = callerOf("full");
		const wanted = [...Object.values(stored), ...ids];
		const found = find(withFull, wanted);
		expect(
			wanted.filter(
				(text) => !found.some((entry) => entry.found.includes(text)),
			),
		).toEqual([]);
		const places = found.map(({ place }) => place);
		for (const place of [
			"public.request_log",
			"public.live_log",
			// Nobody told the search about these two.
			"public.a_new_table",
			`redis ${NEW_STREAM}`,
		]) {
			expect(places).toContain(place);
		}
		expect(
			find(withFull, ["a line of the app"]).map(({ place }) => place),
		).toContain("output handler");
	});
});

describe("once request logs are off", () => {
	const isNew = ({ place, text }: Entry) =>
		!rowsBefore.some((row) => row.place === place && row.text === text);

	it("nothing about a caller is stored or written", () => {
		const { email, ...caller } = callerOf("off");
		const secrets = [...Object.values(caller), email, PASSWORD, ...laterIds];
		expect(laterIds.length).toBeGreaterThan(10);
		expect(
			find([...rowsAfter, ...keysAfter, ...output()], secrets)
				// The account itself, in the database of the project.
				.filter(
					({ place, found }) =>
						!(
							place.endsWith("-auth ploy_users") &&
							found.every((text) => email.includes(text))
						),
				)
				.map(({ place, text, found }) => ({
					place,
					found,
					text: text.slice(0, 600),
				})),
		).toEqual([]);
	});

	it("no request is recorded, and nobody who was called names the caller", () => {
		const recorded = rowsAfter
			.filter(isNew)
			.filter(({ place }) => place.startsWith("public.request_log"));
		expect(recorded.length).toBeGreaterThan(0);
		for (const { text } of recorded) {
			expect(text).not.toContain(config.projectId);
			expect(text).not.toContain(config.deploymentId);
		}
		expect(
			rowsAfter
				.filter(isNew)
				.filter(({ text }) => /"(visitor_hash|trace_id)": "/.test(text)),
		).toEqual([]);
	});

	it("every earlier row is still there and unchanged", () => {
		// A job marks each query about a minute later that it has looked at it.
		const contentOf = ({ place, text }: Entry) =>
			place + text.replace(/"insights_processed_at": (null|"[^"]*")/, "");
		const after = new Set(rowsAfter.map(contentOf));
		expect(rowsBefore.length).toBeGreaterThan(50);
		expect(
			rowsBefore
				.filter(({ place }) => !CHANGING.test(place))
				.filter((entry) => !after.has(contentOf(entry))),
		).toEqual([]);
	});

	it("the same traffic costs the same", () => {
		// If a job was repeated in one of the rounds, this says which.
		expect(ranWithOff).toEqual(ranWithFull);
		expect(priceWithFull).toBeGreaterThan(0);
		expect(priceWithOff).toBeCloseTo(priceWithFull, 9);
	});
});

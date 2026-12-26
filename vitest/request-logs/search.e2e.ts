import { randomInt } from "node:crypto";
import { once } from "node:events";
import { request, type IncomingMessage } from "node:http";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { APP } from "./app.js";
import { findExactTimes, findTexts } from "./find-times.js";
import { allKeys, allProjectRows, allRows, type Entry } from "./search.js";
import { CLIENT_IP_HEADER, SERVICES, startStack, type Stack } from "./stack.js";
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
import { REQUEST_LOGS_SETTLE_SECONDS } from "../../packages/shared/src/index.js";
import { authSchemaSql } from "../../packages/tools/src/auth/schema.js";
import {
	setupTestDatabase,
	type TestDatabaseConfig,
} from "../setup/e2e-utils.js";

const database = await vi.hoisted(async () => {
	process.env.ENCRYPTION_KEY = "0".repeat(64);
	const { createThrowawayDatabase } = await import(
		"../../packages/db/src/testing/throwaway-database.js"
	);
	return await createThrowawayDatabase();
});

/** The npm build of the runtime has no CPU limits. CI runs the one we ship. */
const HAS_CPU_LIMIT = Boolean(process.env.WORKERD_BIN);
const CREDITS = 10;
const PRICE_PER_CPU_MS = 0.00001;
const NEW_STREAM = "request-logs-search:a-new-stream";

type Name = "off" | "full";

/** A project with full request logs that the one under test calls. */
const neighborOf = (name: Name): TestDatabaseConfig => ({
	organizationId: `organization-search-${name}`,
	projectId: `project-neighbor-${name}`,
	deploymentId: `deployment-neighbor-${name}`,
	deploymentUrl: `neighbor-${name}`,
	deploymentBaseUrl: `http://neighbor-${name}.ploy.localtest.me`,
});

function configOf(name: Name): TestDatabaseConfig {
	const url = `search-${name}`;
	return {
		organizationId: `organization-search-${name}`,
		projectId: `project-search-${name}`,
		deploymentId: `deployment-search-${name}`,
		deploymentUrl: url,
		deploymentBaseUrl: `http://${url}.ploy.localtest.me`,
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
}

const configs = {
	off: configOf("off"),
	full: configOf("full"),
};

/** What leads to a project in a line, and what its app logged. */
const namesOf = (name: Name) => [
	configs[name].projectId,
	configs[name].deploymentId,
	configs[name].organizationId,
	configs[name].deploymentUrl,
	"a line of the app",
];

const PASSWORD = "secret-password";

/** A new address and email each time, as sign-in limits outlast a run. */
const RUN = randomInt(1, 250 * 250);

/** Everything a caller brings. None of it may be found again. */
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

async function call(
	name: Name,
	path: string,
	body?: unknown,
): Promise<{ status: number | undefined; id: string }> {
	const caller = callerOf(name);
	const outgoing = request({
		host: "127.0.0.1",
		port: stack.handlerPort,
		path,
		method: body ? "POST" : "GET",
		headers: {
			Host: new URL(configs[name].deploymentBaseUrl).host,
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
		id: String(response.headers["x-request-id"] ?? ""),
	};
}

/** Uses everything once. Returns the ids of the requests. */
async function useEverything(name: Name): Promise<string[]> {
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

/** Has the cron of a project run once, a few seconds from now. */
async function addCron(name: Name): Promise<void> {
	const at = new Date(Date.now() + 3000);
	await db.insert(tables.projectCronBinding).values({
		id: `cron-search-${name}`,
		projectId: configs[name].projectId,
		bindingName: "CRON",
		cronExpression: `${at.getUTCSeconds()} ${at.getUTCMinutes()} ${at.getUTCHours()} * * *`,
	});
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
async function waitForWork(name: Name, jobsToo: boolean): Promise<void> {
	const { organizationId, projectId } = configs[name];
	const resource = (kind: string) => `${organizationId}-${kind}`;
	await vi.waitFor(
		async () => {
			expect(
				await valuesOf(
					sql`select string_agg(status::text, ' ') from queue_message where queue_id = ${resource("queue")}`,
					sql`select string_agg(status::text, ' ') from timer_entry where source_project_id = ${projectId}`,
					sql`select string_agg(status::text, ' ') from workflow_execution where workflow_id = ${resource("flow")}`,
					sql`select string_agg(status::text, ' ') from cron_execution where project_cron_binding_id = ${`cron-search-${name}`}`,
				),
			).toEqual(["acknowledged", "fired", "completed", "completed"]);
		},
		{ timeout: 40_000, interval: 250 },
	);
	const ended = new Date();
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
			if (jobsToo) {
				const cursor = await db.query.analyticsCursor.findFirst();
				expect(cursor?.updatedAt.getTime()).toBeGreaterThan(ended.getTime());
			}
		},
		{ timeout: 120_000, interval: 7000 },
	);
}

interface Finding {
	place: string;
	text: string;
	/** What the caller brought, and ids of the requests. */
	secrets: string[];
	/** Later than the start of the traffic, and not a full hour. */
	times: string[];
}

/** Everything that is stored or was written since `start()`. */
class Search {
	private before = new Set<string>();
	private outputLengths: number[] = [];
	private since = 0;

	public async start(): Promise<void> {
		// The services first finish what other tests left in Redis.
		await vi.waitFor(
			async () => {
				const last = this.before;
				this.before = new Set((await allKeys()).map(({ text }) => text));
				expect([...this.before].sort()).toEqual([...last].sort());
			},
			{ timeout: 60_000, interval: 2000 },
		);
		this.outputLengths = SERVICES.map((name) => stack.output(name).length);
		await new Promise((done) => setTimeout(done, 10));
		this.since = Date.now();
	}

	public output(): Entry[] {
		return SERVICES.flatMap((name, index) =>
			stack
				.output(name)
				.slice(this.outputLengths[index])
				.split("\n")
				.map((text) => ({ place: `output ${name}`, text })),
		);
	}

	/** The lines that contain one of the texts. */
	public outputWith(texts: string[]): string[] {
		return this.output()
			.map(({ text }) => text)
			.filter((line) => texts.some((text) => line.includes(text)));
	}

	public async find(secrets: string[]): Promise<Finding[]> {
		const entries: Entry[] = [
			...(await allRows()),
			...(await allKeys()).filter(({ text }) => !this.before.has(text)),
			...(await allProjectRows(stack.dbUrl, await stack.databases())),
			...this.output(),
		];
		return entries
			.map((entry) => ({
				...entry,
				secrets: findTexts(entry.text, secrets),
				times: findExactTimes(entry.text, this.since),
			}))
			.filter(({ secrets, times }) => secrets.length + times.length > 0);
	}
}

/**
 * Where an exact time may stand although request logs are off, and why. A new
 * table or key is not in this list, so it fails until somebody looked at it.
 */
const EXACT_TIMES_ALLOWED: { place: RegExp; text?: RegExp; why: string }[] = [
	{
		place: /^public\.analytics_cursor$/,
		why: "when a job of the platform last ran",
	},
	{
		place: /^redis diagnostics:metrics:v1$/,
		why: "when a job of the platform last ran",
	},
	{
		place: /^public\.project_cron_binding$/,
		why: "follows from the schedule of the cron",
	},
	{
		place: /^redis organization-search-off:cache:key$/,
		why: "exception: when a waiting entry of the cache expires",
	},
	{
		place: /^redis cache-usage:organization-search-off:expiry$/,
		why: "exception: when a waiting entry of the cache expires",
	},
	{
		place: /^organization-search-off-state kv$/,
		text: /"key":"short"/,
		why: "exception: when a waiting entry of the state expires",
	},
	{
		place: /^public\.request_log$/,
		text: /"project_id": "project-neighbor-off"|https:\/\/neighbor-off\//,
		why: "the called project has full request logs",
	},
	{
		place: /^public\.request_log_correlation$/,
		why: "of the request to the called project",
	},
	{
		place: /^redis request_log_stream$/,
		why: "of the request to the called project",
	},
	{
		place: /^public\.organization$/,
		text: /"id": "organization-search-off"/,
		why: "when the request to the called project was paid",
	},
	{
		place: /^output /,
		why: "a failure without a word about whose request it was, see below",
	},
];

beforeAll(async () => {
	stack = await startStack({ worker: APP, cpuLimitMs: 100 });
	for (const name of ["off", "full"] as const) {
		const config = configs[name];
		const neighbor = neighborOf(name);
		await setupTestDatabase(neighbor);
		await setupTestDatabase(config);
		await db
			.update(tables.organization)
			.set({ credits: String(CREDITS) })
			.where(eq(tables.organization.id, config.organizationId));
		await db
			.update(tables.project)
			.set({
				requestLogs: name === "off" ? RequestLogs.OFF : RequestLogs.FULL,
			})
			.where(eq(tables.project.id, config.projectId));
		await db.insert(tables.projectServiceBinding).values({
			projectId: config.projectId,
			targetProjectId: neighbor.projectId,
			bindingName: "TARGET",
		});
		const response = await fetch(stack.dbUrl, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				databaseId: config.authBinding?.databaseId,
				method: "exec",
				query: authSchemaSql(),
			}),
		});
		expect(response.status).toBe(200);
	}
}, 180_000);

afterAll(async () => {
	await stack.stop();
	await closeDatabase();
	await closeRedisClient();
	await database.drop();
}, 60_000);

/** Some of the places that have exact times with full request logs. */
const WITH_EXACT_TIMES = [
	"public.cron_execution",
	"public.db_usage_log",
	"public.internal_usage_log",
	"public.live_log",
	"public.queue_message",
	"public.queue_usage_log",
	"public.request_log",
	"public.timer_entry",
	"public.workflow_execution",
	"public.workflow_step_execution",
	"public.workflow_usage_log",
	"organization-search-full-auth ploy_sessions",
	"organization-search-full-auth ploy_users",
	"redis ai_usage_stream",
	"redis cache-usage:organization-search-full:written",
	"redis db_usage_log_stream",
	"redis live_log_stream",
	"redis request_log_stream",
	"output handler",
];

/** What stays after request logs of the project were turned off, and why. */
const NOT_CLEANED: { place: RegExp; text?: RegExp; why: string }[] = [
	...EXACT_TIMES_ALLOWED.filter(({ place }) =>
		/analytics_cursor|diagnostics:metrics|project_cron_binding|output/.test(
			place.source,
		),
	),
	{
		place: /^public\.a_new_table$/,
		why: "made by this test",
	},
	{
		place: /^public\.project(_request_logs_cleanup)?$/,
		why: "when a member changed the setting",
	},
	{
		place: /^public\.organization$/,
		why: "when the organization last paid, for all of its projects",
	},
	{
		place: /^public\.(request_log|project_analytics_hourly|live_log)$/,
		text: /"deployment_id": "deployment-neighbor-/,
		why: "the called project has full request logs",
	},
	{
		place: /^public\.request_log_correlation$/,
		why: "of the request to the called project",
	},
	{
		place: /^redis \w+_stream$/,
		text: / last id /,
		why: "when anything was last added, by any project",
	},
	{
		place: /^organization-search-off-/,
		why: "of the traffic before",
	},
	// Not cleaned yet, see docs/request-logs-setting.md.
	{
		place:
			/^public\.(db_usage_log|internal_usage_log|query_insights_aggregate|query_plan_sample|queue_usage_log|workflow_usage_log)$/,
		why: "usage",
	},
	{
		place: /^organization-search-full-(auth ploy_\w+|state kv)$/,
		why: "sign-in data and state",
	},
	{
		place: /^redis (ploy-auth:|cache-usage:|organization-search-full:cache:)/,
		why: "sign-in data and caches",
	},
];

const describeFinding = ({ place, text, ...found }: Finding) =>
	`${place}: ${JSON.stringify(found)} in ${text.slice(0, 600)}`;

/** What the traffic cost without the CPU time, which differs every time. */
async function priceOf(name: Name): Promise<number> {
	const organization = await db.query.organization.findFirst({
		where: { id: configs[name].organizationId },
		columns: { credits: true, usageCpuMs: true },
	});
	const spent = CREDITS - Number(organization?.credits);
	expect(spent).toBeGreaterThan(0);
	return spent - Number(organization?.usageCpuMs) * PRICE_PER_CPU_MS;
}

describe("a request of a project with request logs off", () => {
	const search = new Search();
	let findings: Finding[];

	beforeAll(async () => {
		await search.start();
		await addCron("off");
		const ids = await useEverything("off");
		expect(ids.length).toBeGreaterThan(10);
		await waitForWork("off", true);
		findings = await search.find([
			...Object.values(callerOf("off")),
			PASSWORD,
			"secret-",
			...ids,
		]);
	}, 200_000);

	it("leaves nothing about its caller, wherever one looks", () => {
		expect(
			findings
				.filter(({ secrets }) => secrets.length > 0)
				// The account itself, in the database of the project.
				.filter(
					({ place, secrets }) =>
						place !== "organization-search-off-auth ploy_users" ||
						secrets.some(
							(secret) =>
								secret !== callerOf("off").email && secret !== "secret-",
						),
				)
				.map(describeFinding),
		).toEqual([]);
	});

	it("leaves no exact time of it", () => {
		expect(
			findings
				.filter(({ times }) => times.length > 0)
				.filter(
					(finding) =>
						!EXACT_TIMES_ALLOWED.some(
							({ place, text }) =>
								place.test(finding.place) && (text?.test(finding.text) ?? true),
						),
				)
				.map(describeFinding),
		).toEqual([]);
	});

	it("is not named in the output of any service", () => {
		expect(search.outputWith(namesOf("off"))).toEqual([]);
	});

	it("is not named by the project it called", async () => {
		const rows = (await allRows()).filter(({ place }) =>
			place.startsWith("public.request_log"),
		);
		expect(rows.length).toBeGreaterThan(0);
		for (const { text } of rows) {
			expect(text).not.toContain(configs.off.projectId);
			expect(text).not.toContain(configs.off.deploymentId);
		}
	});
});

describe("the same traffic with full request logs", () => {
	const search = new Search();
	let findings: Finding[];
	let ids: string[];
	const caller = callerOf("full");

	beforeAll(async () => {
		await search.start();
		await addCron("full");
		ids = await useEverything("full");
		await waitForWork("full", false);
		await db.execute(sql`create table a_new_table (value jsonb)`);
		await db.execute(
			sql`insert into a_new_table values (${JSON.stringify({ ip: caller.ip, at: new Date(Date.now() - 1) })}::jsonb)`,
		);
		const otherRedis = redisClient.duplicate({ db: 11 });
		await otherRedis.xadd(NEW_STREAM, "*", "ip", caller.ip);
		await otherRedis.expire(NEW_STREAM, 60);
		otherRedis.disconnect();
		findings = await search.find([...Object.values(caller), ...ids]);
	}, 200_000);

	const foundIn = (place: string) =>
		findings.filter((finding) => finding.place === place);

	it("is found, so the search can find it", () => {
		const found = new Set(findings.flatMap(({ secrets }) => secrets));
		// Ploy never stores a cookie.
		const { cookie: _, ...stored } = caller;
		expect(
			[...Object.values(stored), ...ids].filter((secret) => !found.has(secret)),
		).toEqual([]);

		const places = new Set(
			findings
				.filter(({ times }) => times.length > 0)
				.map(({ place }) => place),
		);
		expect(WITH_EXACT_TIMES.filter((place) => !places.has(place))).toEqual([]);

		expect(search.outputWith(namesOf("full"))).not.toEqual([]);
	});

	it("is found in a table and in a Redis database nobody told the search about", () => {
		for (const place of ["public.a_new_table", `redis ${NEW_STREAM}`]) {
			expect(foundIn(place).flatMap(({ secrets }) => secrets)).toEqual([
				caller.ip,
			]);
			expect(
				foundIn(place).flatMap(({ times }) => times).length,
			).toBeGreaterThan(0);
		}
	});

	it("costs the same", async () => {
		expect(await priceOf("full")).toBeCloseTo(await priceOf("off"), 9);
	});

	describe("after request logs were turned off", () => {
		beforeAll(async () => {
			const { projectId } = configs.full;
			await db
				.update(tables.project)
				.set({ requestLogs: RequestLogs.OFF })
				.where(eq(tables.project.id, projectId));
			// As if the change was made a while ago.
			const startedAt = new Date(
				Date.now() - REQUEST_LOGS_SETTLE_SECONDS * 1000,
			);
			await db
				.insert(tables.projectRequestLogsCleanup)
				.values({ projectId, startedAt, runAfter: startedAt });
			await vi.waitFor(
				async () => {
					const cleanup = await db.query.projectRequestLogsCleanup.findFirst({
						where: { projectId: { eq: projectId } },
					});
					expect(cleanup).toMatchObject({
						lastError: null,
						completedAt: expect.any(Date) as Date,
					});
				},
				{ timeout: 150_000, interval: 1000 },
			);
			// The runs keep their ids for a while after they ended. As if that and
			// the hour until the next look had passed.
			await db
				.update(tables.workflowExecution)
				.set({
					completedAt: sql`${tables.workflowExecution.completedAt} - interval '4 hours'`,
				})
				.where(eq(tables.workflowExecution.sourceProjectId, projectId));
			await db
				.update(tables.projectRequestLogsCleanup)
				.set({ runAfter: startedAt })
				.where(eq(tables.projectRequestLogsCleanup.projectId, projectId));
			await vi.waitFor(
				async () => {
					expect(
						await db.query.projectRequestLogsCleanupRow.findMany({
							where: { projectId: { eq: projectId } },
						}),
					).toEqual([]);
				},
				{ timeout: 30_000, interval: 1000 },
			);
			findings = (
				await search.find([...Object.values(caller), "secret-", ...ids])
			).filter(
				(finding) =>
					!NOT_CLEANED.some(
						({ place, text }) =>
							place.test(finding.place) && (text?.test(finding.text) ?? true),
					),
			);
		}, 200_000);

		it("is found in none of the places that are cleaned", () => {
			expect(findings.map(describeFinding)).toEqual([]);
		});

		it("still costs the same", async () => {
			expect(await priceOf("full")).toBeCloseTo(await priceOf("off"), 9);
		});
	});
});

import { randomUUID } from "node:crypto";

import { OpenAPIHono } from "@hono/zod-openapi";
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

import { resolveRoutes } from "@/routes/deployment-resolver/resolve.js";
import { logsRoutes } from "@/routes/logs/ingest.js";
import { resolveDeploymentRequestLogs } from "@/services/deployment-resolver.js";

import {
	ANONYMOUS_LIVE_LOG_STREAM,
	LIVE_LOG_STREAM,
	redisClient,
	requestCounterRedisClient,
	REQUEST_COUNTER_OPEN_KEY,
	REQUEST_LOG_STREAM,
	streamsRedisClient,
} from "@meetploy/cache";
import {
	db,
	DeploymentStatus,
	eq,
	ProjectKind,
	RequestLogs,
	tables,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";
import { REQUEST_LOGS_CHANGE_SECONDS } from "@meetploy/shared";

import { requestsRoutes } from "./ingest.js";

// Against Postgres and Redis: what the internal API writes for a project whose
// request logs are off, whatever the handler sends.

const app = new OpenAPIHono();
app.route("/requests", requestsRoutes);
app.route("/logs", logsRoutes);
app.route("/deployment-resolver", resolveRoutes);

const run = randomUUID().slice(0, 8);
const organizationId = `rl-org-${run}`;

interface Target {
	projectId: string;
	deploymentId: string;
	host: string;
}

const target = (name: string): Target => ({
	projectId: `rl-${name}-${run}`,
	deploymentId: `rl-${name}-deployment-${run}`,
	host: `rl-${name}-${run}.ploy.localtest.me`,
});
const off = target("off");
const full = target("full");

const CLIENT = {
	clientIp: "203.0.113.77",
	userAgent: "SecretBrowser/7.1",
	origin: "https://secret-referer.example.test",
	traceId: "secret-trace",
	requestId: "5b0f7e0e-52c5-4c55-9d3f-0f3f7a1b2c3d",
};
const SECRETS = [...Object.values(CLIENT), "secret-path", "secret-query"];
const CPU_MS = 12.5;

function requestLog(of: Target, overrides: Record<string, unknown> = {}) {
	return {
		id: "row-id",
		createdAt: new Date().toISOString(),
		eventTimestamp: Date.now(),
		url: `https://${of.host}/secret-path?secret-query`,
		method: "GET",
		headers: { "user-agent": CLIENT.userAgent, cookie: "secret-path" },
		statusCode: 200,
		cpuTime: CPU_MS,
		requestSize: 100,
		responseSize: 200,
		deploymentId: of.deploymentId,
		projectId: of.projectId,
		organizationId,
		...CLIENT,
		...overrides,
	};
}

function consoleLog(of: Target, overrides: Record<string, unknown> = {}) {
	const now = Date.now();
	return {
		url: `https://${of.host}/secret-path?secret-query`,
		traceId: CLIENT.traceId,
		deploymentId: of.deploymentId,
		projectId: of.projectId,
		event: {
			event: {
				request: {
					url: `https://${of.host}/secret-path`,
					method: "GET",
					headers: { "user-agent": CLIENT.userAgent },
				},
			},
			logs: [
				{
					id: "line-id",
					createdAt: new Date(now).toISOString(),
					level: "info",
					message: ["a line of the app"],
					timestamp: now,
				},
			],
		},
		...overrides,
	};
}

async function post(path: string, body: unknown): Promise<Response> {
	return await app.request(path, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
}

async function entries(stream: string): Promise<string[]> {
	return (await streamsRedisClient.xrange(stream, "-", "+")).map(([, fields]) =>
		fields.join("\n"),
	);
}

/** The counters by name, with the group they belong to. */
async function counters(): Promise<Record<string, Record<string, number>>> {
	const groups: Record<string, Record<string, number>> = {};
	for (const [field, value] of Object.entries(
		await streamsRedisClient.hgetall(REQUEST_COUNTER_OPEN_KEY),
	)) {
		const [deployment, organization, , kind, name] = JSON.parse(field) as [
			string,
			string,
			number,
			string,
			string,
		];
		(groups[[deployment, organization, kind].join(" ")] ??= {})[name] =
			Number(value);
	}
	return groups;
}

/** Everything in Redis, as text. */
async function everythingInRedis(): Promise<string> {
	const seen = await streamsRedisClient.keys("request_counters:*");
	return JSON.stringify([
		seen,
		await entries(REQUEST_LOG_STREAM),
		await entries(LIVE_LOG_STREAM),
		await entries(ANONYMOUS_LIVE_LOG_STREAM),
		await streamsRedisClient.hgetall(REQUEST_COUNTER_OPEN_KEY),
	]);
}

async function clearRedis(): Promise<void> {
	await streamsRedisClient.del(
		REQUEST_LOG_STREAM,
		LIVE_LOG_STREAM,
		ANONYMOUS_LIVE_LOG_STREAM,
		REQUEST_COUNTER_OPEN_KEY,
		...(await streamsRedisClient.keys("request_counters:*")),
	);
}

async function setRequestLogs(of: Target, value: RequestLogs): Promise<void> {
	await db
		.update(tables.project)
		.set({ requestLogs: value })
		.where(eq(tables.project.id, of.projectId));
}

const offGroup = `${off.deploymentId} ${organizationId} request`;

beforeAll(async () => {
	await db
		.insert(tables.organization)
		.values({ id: organizationId, name: "Request logs" });
	for (const { projectId, deploymentId, host } of [off, full]) {
		await db.insert(tables.project).values({
			id: projectId,
			organizationId,
			name: "Request logs",
			kind: ProjectKind.DYNAMIC,
			deploymentUrl: host.split(".")[0],
		});
		await db.insert(tables.deployment).values({
			id: deploymentId,
			projectId,
			commitSha: "abc123",
			commitMessage: "test",
			branch: "main",
			sanitizedBranch: "main",
			url: `${deploymentId}.ploy.localtest.me`,
			status: DeploymentStatus.SUCCESS,
		});
		await db
			.update(tables.project)
			.set({ latestDeploymentId: deploymentId })
			.where(eq(tables.project.id, projectId));
	}
});

beforeEach(async () => {
	await clearRedis();
	await setRequestLogs(off, RequestLogs.OFF);
	await setRequestLogs(full, RequestLogs.FULL);
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

afterAll(async () => {
	await clearRedis();
	await db
		.delete(tables.organization)
		.where(eq(tables.organization.id, organizationId));
	const cached = await redisClient.keys(`*${run}*`);
	if (cached.length > 0) {
		await redisClient.del(cached);
	}
});

describe("a request of a project with request logs off", () => {
	it("is only counted, also when the handler still sends all of it", async () => {
		const logged = (["error", "warn", "info"] as const).map((level) =>
			vi.spyOn(logger, level),
		);
		const body = requestLog(off);
		expect((await post("/requests/ingest", body)).status).toBe(200);

		expect(await entries(REQUEST_LOG_STREAM)).toEqual([]);
		expect(await counters()).toEqual({
			[offGroup]: {
				requests: 1,
				cpuTimeNs: CPU_MS * 1_000_000,
				requestBytes: 100,
				responseBytes: 200,
				successResponses: 1,
			},
		});
		const stored = await everythingInRedis();
		for (const secret of [...SECRETS, "row-id", "visitorHash"]) {
			expect(stored).not.toContain(secret);
		}
		for (const spy of logged) {
			expect(spy).not.toHaveBeenCalled();
		}
	});

	it("is counted the same way when the handler sends only numbers", async () => {
		const { cpuTime, requestSize, responseSize, statusCode } = requestLog(off);
		await post("/requests/ingest", requestLog(off));
		const received = await counters();
		await clearRedis();
		const response = await post("/requests/count", {
			deploymentId: off.deploymentId,
			organizationId,
			hour: new Date(
				Math.floor(Date.now() / 3_600_000) * 3_600_000,
			).toISOString(),
			kind: "request",
			statusCode,
			cpuTime,
			requestSize,
			responseSize,
		});
		expect(response.status).toBe(200);
		expect(await counters()).toEqual(received);
	});

	it("is counted without the values that cannot be added", async () => {
		const warn = vi.spyOn(logger, "warn").mockReturnValue(undefined);
		const response = await post("/requests/count", {
			deploymentId: off.deploymentId,
			organizationId,
			hour: "not a time",
			kind: "request",
			statusCode: 200,
			cpuTime: null,
			requestSize: 1.5,
			responseSize: -1,
		});
		expect(response.status).toBe(200);
		expect(await counters()).toEqual({
			[offGroup]: { requests: 1, successResponses: 1 },
		});
		expect(warn.mock.calls).toEqual([
			[
				"Counted a request without its unusable values",
				{ values: ["requestBytes", "responseBytes", "startedAt"] },
			],
		]);
	});

	it.each([
		["application_exception", 200, "applicationExceptionFailures"],
		["platform_runtime", 500, "platformRuntimeFailures"],
		// A category of a newer handler, or none: the request is billed anyway.
		["something_new", 500, "unknownFailures"],
		[undefined, 503, "unknownFailures"],
	])(
		"is counted as failed for %s with status %i",
		async (failure, statusCode, name) => {
			const response = await post("/requests/count", {
				deploymentId: off.deploymentId,
				organizationId,
				hour: new Date().toISOString(),
				kind: "request",
				statusCode,
				failure,
			});
			expect(response.status).toBe(200);
			expect(await counters()).toEqual({
				[offGroup]: {
					requests: 1,
					[statusCode === 200 ? "successResponses" : "serverErrorResponses"]: 1,
					[name]: 1,
				},
			});
		},
	);

	it("refuses a count that says anything about the caller", async () => {
		const response = await post("/requests/count", {
			deploymentId: off.deploymentId,
			organizationId,
			hour: new Date().toISOString(),
			kind: "request",
			clientIp: CLIENT.clientIp,
		});
		expect(response.status).toBe(400);
		expect(await counters()).toEqual({});
	});

	it("does not name its URL in an error", async () => {
		const error = vi.spyOn(logger, "error").mockReturnValue(undefined);
		vi.spyOn(requestCounterRedisClient, "eval").mockRejectedValue(
			new Error("Redis is down"),
		);
		expect((await post("/requests/ingest", requestLog(off))).status).toBe(500);
		expect(error).toHaveBeenCalled();
		const lines = JSON.stringify(error.mock.calls);
		for (const secret of SECRETS) {
			expect(lines).not.toContain(secret);
		}
	});
});

describe("a console line of a project with request logs off", () => {
	it("is kept without its request, its caller or an exact time", async () => {
		expect((await post("/logs/ingest", consoleLog(off))).status).toBe(200);
		const [line, ...others] = await entries(ANONYMOUS_LIVE_LOG_STREAM);
		expect(await entries(LIVE_LOG_STREAM)).toEqual([]);
		expect(others).toEqual([]);
		expect(line).toContain("a line of the app");
		for (const secret of [...SECRETS, "line-id", off.host]) {
			expect(line).not.toContain(secret);
		}
		for (const time of line.match(/\d{4}-\d\d-\d\dT[\d:.]+Z/g) ?? []) {
			expect(Date.parse(time) % 3_600_000).toBe(0);
		}
		expect(line).toMatch(/\d{4}-\d\d-\d\dT/);
	});
});

describe("a line of a workflow step", () => {
	const run = `run-${randomUUID()}`;
	const line = (of: Target) => {
		const body = consoleLog(of);
		return {
			...body,
			workflow: { workflowName: "sync", workflowExecutionId: run },
			event: {
				...body.event,
				logs: body.event.logs.map((log) => ({
					...log,
					metadata: {
						workflowStep: { stepName: "fetch", workflowExecutionId: run },
					},
				})),
			},
		};
	};

	it.each([
		["does not name the run with request logs off", () => off, 0],
		["names the run with request logs full", () => full, 2],
	])("%s", async (_, target, mentions) => {
		expect((await post("/logs/ingest", line(target()))).status).toBe(200);
		const [stored] = await entries(
			mentions === 0 ? ANONYMOUS_LIVE_LOG_STREAM : LIVE_LOG_STREAM,
		);
		expect(stored).toContain('"workflowName":"sync"');
		expect(stored).toContain('"stepName":"fetch"');
		expect(stored.split(run)).toHaveLength(mentions + 1);
		// Tells the worker how to store it.
		expect(stored.includes('"anonymous":true')).toBe(mentions === 0);
	});
});

describe("a project with request logs full", () => {
	it("is recorded as before", async () => {
		await post("/requests/ingest", requestLog(full));
		await post("/logs/ingest", consoleLog(full));
		const [row] = await entries(REQUEST_LOG_STREAM);
		for (const kept of [
			CLIENT.clientIp,
			CLIENT.userAgent,
			CLIENT.origin,
			CLIENT.traceId,
			CLIENT.requestId,
			"row-id",
			"secret-query",
			"visitorHash",
		]) {
			expect(row).toContain(kept);
		}
		const [line] = await entries(LIVE_LOG_STREAM);
		for (const kept of ["line-id", "secret-query", CLIENT.traceId]) {
			expect(line).toContain(kept);
		}
		expect(await counters()).toEqual({});
	});

	it("does not name the caller of a service call whose request logs are off", async () => {
		const call = { callerDeploymentId: off.deploymentId };
		await post("/requests/ingest", requestLog(full, call));
		await post("/logs/ingest", consoleLog(full, call));
		const [row] = await entries(REQUEST_LOG_STREAM);
		const [line] = await entries(LIVE_LOG_STREAM);
		for (const hidden of [
			off.deploymentId,
			CLIENT.clientIp,
			CLIENT.userAgent,
			CLIENT.origin,
			CLIENT.traceId,
		]) {
			expect(row).not.toContain(hidden);
			expect(line).not.toContain(hidden);
		}
		expect(row).toContain("row-id");
		// Made from the address and the browser.
		expect(row).not.toContain("visitorHash");

		await clearRedis();
		await setRequestLogs(off, RequestLogs.FULL);
		await post("/requests/ingest", requestLog(full, call));
		expect((await entries(REQUEST_LOG_STREAM))[0]).toContain(off.deploymentId);
	});
});

describe("the setting", () => {
	it("is part of what the handler resolves", async () => {
		for (const [of, requestLogs] of [
			[off, "off"],
			[full, "full"],
		] as const) {
			for (const path of [
				`resolve?url=${of.host}`,
				`runtime/${of.projectId}/${of.deploymentId}?host=${of.host}`,
			]) {
				const response = await app.request(`/deployment-resolver/${path}`);
				expect(await response.json()).toMatchObject({ requestLogs });
			}
		}
	});

	it("can be asked for with nothing but the host", async () => {
		const ask = async (host: string) =>
			await (await post("/requests/setting", { host })).json();
		expect(await ask(off.host)).toEqual({
			scope: {
				deploymentId: off.deploymentId,
				organizationId,
				requestLogs: "off",
			},
		});
		expect(await ask(full.host)).toMatchObject({
			scope: { requestLogs: "full" },
		});
	});

	it("is off for a deployment that cannot be found", async () => {
		expect(await resolveDeploymentRequestLogs(randomUUID())).toMatchObject({
			keepsRequestLogs: false,
		});
	});

	describe("while it is cached", () => {
		const start = Date.now();
		const at = (seconds: number) =>
			vi.setSystemTime(new Date(start + seconds * 1000));
		const resolved = async () =>
			await (
				await app.request(`/deployment-resolver/resolve?url=${full.host}`)
			).json();

		beforeEach(() => {
			vi.stubEnv("NODE_ENV", "production");
			vi.useFakeTimers({ toFake: ["Date"], now: start });
		});

		it("follows a change within the time the setting names", async () => {
			expect(await resolved()).toMatchObject({ requestLogs: "full" });
			await setRequestLogs(full, RequestLogs.OFF);
			// The handler keeps an answer for up to 5 seconds.
			at(REQUEST_LOGS_CHANGE_SECONDS - 5);
			expect(await resolved()).toMatchObject({ requestLogs: "off" });
			await post("/requests/ingest", requestLog(full));
			expect(await entries(REQUEST_LOG_STREAM)).toEqual([]);
			expect(Object.keys(await counters())).toHaveLength(1);
		});

		it("counts as off once it could not be read again", async () => {
			const of = full.deploymentId;
			at(1000);
			expect(await resolveDeploymentRequestLogs(of)).toMatchObject({
				keepsRequestLogs: true,
			});
			vi.spyOn(db.query.deployment, "findFirst").mockRejectedValue(
				new Error("Postgres is down"),
			);
			vi.spyOn(logger, "warn").mockReturnValue(undefined);
			at(1000 + REQUEST_LOGS_CHANGE_SECONDS + 1);
			expect(await resolveDeploymentRequestLogs(of)).toMatchObject({
				organizationId,
				keepsRequestLogs: false,
			});
		});
	});
});

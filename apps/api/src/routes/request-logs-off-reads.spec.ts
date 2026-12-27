import { randomUUID } from "node:crypto";

import { OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
	AnalyticsDimension,
	closeDatabase,
	db,
	eq,
	OrganizationRole,
	RequestLogs,
	tables,
} from "@meetploy/db";
import { createMcpTools } from "@meetploy/mcp";
import { fullHour } from "@meetploy/shared";

import { analyticsRoutes } from "./analytics.js";
import { orgAnalyticsRoutes } from "./org-analytics.js";
import { projectErrorsRoutes } from "./project-errors.js";
import { projects } from "./projects.js";

import type { ServerTypes } from "@/vars.js";

const HOUR_MS = 3_600_000;
const userId = randomUUID();
const mixed = randomUUID();
const off = randomUUID();
const full = randomUUID();
const hour = new Date(fullHour(Date.now()).getTime() - 2 * HOUR_MS);

const app = new OpenAPIHono<ServerTypes>();
app.use("*", async (c, next) => {
	c.set("user", { id: userId } as ServerTypes["Variables"]["user"]);
	await next();
});
for (const routes of [projects, analyticsRoutes, projectErrorsRoutes]) {
	app.route("/projects", routes);
}
app.route("/orgs", orgAnalyticsRoutes);
app.onError((error, c) =>
	error instanceof HTTPException
		? c.json({ message: error.message }, error.status)
		: c.json({ message: String(error) }, 500),
);

type Body = Record<string, never> & {
	requestLogs: string;
	summary: Record<string, unknown> & { causes: Record<string, unknown> };
	data: { timestamp: string; value: number }[];
	timeseries: Record<string, unknown>[];
	projects: {
		id: string;
		requestLogs: string;
		summary: Record<string, unknown>;
		series: Record<string, number[]>;
	}[];
};

async function get(path: string): Promise<Body> {
	const response = await app.request(path);
	expect([path, response.status]).toEqual([path, 200]);
	return (await response.json()) as Body;
}

const mcp = createMcpTools({
	userId,
	organizationIds: [mixed],
	db,
});

/**
 * The same traffic for each project: 6 requests, of which 3 failed. With
 * `counted`, request logs were turned off after the first one.
 */
async function traffic(projectId: string, counted: boolean) {
	await db.insert(tables.projectAnalyticsHourly).values({
		projectId,
		deploymentId: projectId,
		periodStart: hour,
		uniqueVisitors: counted ? 1 : 2,
		pageviews: counted ? 1 : 2,
		liveLogErrors: 1,
		failedApplication: 1,
		processedAt: new Date(),
		...(counted
			? {
					totalRequests: 1,
					errors: 2,
					totalRequestSize: 10,
					totalResponseSize: 100,
					timedRequests: 1,
					sumWallTime: 1000,
					sumCpuTime: 2,
					failedRequests: 1,
				}
			: {
					totalRequests: 6,
					errors: 4,
					totalRequestSize: 100,
					totalResponseSize: 1000,
					timedRequests: 6,
					sumWallTime: 60,
					sumCpuTime: 12,
					failedRequests: 3,
					failedException: 1,
					failedPlatform: 1,
				}),
	});
	for (const [dimension, key] of [
		[AnalyticsDimension.PATH, "/secret"],
		[AnalyticsDimension.ORIGIN, "https://referrer.example.com"],
		[AnalyticsDimension.STATUS_CODE, "500"],
	] as const) {
		await db.insert(tables.analyticsBreakdown).values({
			deploymentId: projectId,
			periodStart: hour,
			dimension,
			key,
			count: 1,
		});
	}
	await db.insert(tables.requestLog).values({
		deploymentId: projectId,
		method: "GET",
		path: "/secret",
		url: "https://app.example.com/secret",
		headers: {},
		statusCode: 500,
		outcome: "ok",
		wallTime: counted ? 1000 : 10,
		timestamp: new Date(hour.getTime() + 60_000),
	});
	if (!counted) {
		return;
	}
	const counter = {
		deploymentId: projectId,
		periodStart: hour,
		kind: "request" as const,
		requests: 4n,
		cpuTimeNs: 8_000_000n,
		requestBytes: 80n,
		responseBytes: 800n,
		informationalResponses: 0n,
		successResponses: 2n,
		redirectResponses: 0n,
		clientErrorResponses: 1n,
		serverErrorResponses: 1n,
		otherResponses: 0n,
	};
	await db.insert(tables.requestCounterHourly).values([
		counter,
		{
			...counter,
			kind: "cron" as const,
			requests: 1n,
			cpuTimeNs: 2_000_000n,
			requestBytes: 10n,
			responseBytes: 100n,
			successResponses: 0n,
			clientErrorResponses: 0n,
			serverErrorResponses: 1n,
		},
		// Outside of the time range.
		{ ...counter, periodStart: new Date(hour.getTime() - 48 * HOUR_MS) },
	]);
}

beforeAll(async () => {
	await db
		.insert(tables.user)
		.values({ id: userId, email: `${userId}@example.test` });
	for (const id of [mixed]) {
		await db.insert(tables.organization).values({ id, name: "Fixture" });
		await db.insert(tables.userOrganization).values({
			userId,
			organizationId: id,
			role: OrganizationRole.OWNER,
		});
	}
	for (const [id, organizationId] of [
		[off, mixed],
		[full, mixed],
	]) {
		await db.insert(tables.project).values({
			id,
			name: id === full ? "full" : "off",
			organizationId,
			deploymentUrl: id,
			requestLogs: id === full ? RequestLogs.FULL : RequestLogs.OFF,
		});
		await db
			.insert(tables.deployment)
			.values({ id, projectId: id, commitSha: "commit", url: id });
		await db
			.update(tables.project)
			.set({ latestDeploymentId: id })
			.where(eq(tables.project.id, id));
		await traffic(id, id !== full);
	}
});

afterAll(async () => {
	for (const id of [off, full]) {
		await db
			.delete(tables.projectAnalyticsHourly)
			.where(eq(tables.projectAnalyticsHourly.projectId, id));
		await db
			.delete(tables.requestLog)
			.where(eq(tables.requestLog.deploymentId, id));
		await db
			.delete(tables.analyticsBreakdown)
			.where(eq(tables.analyticsBreakdown.deploymentId, id));
		await db.delete(tables.project).where(eq(tables.project.id, id));
	}
	for (const id of [mixed]) {
		await db.delete(tables.organization).where(eq(tables.organization.id, id));
	}
	await closeDatabase();
});

const KNOWN = {
	totalRequests: 6,
	errors: 4,
	totalBandwidth: "1100",
	totalRequestBytes: "100",
	totalResponseBytes: "1000",
	avgCpuTime: 2,
	totalCpuTime: 12,
};
const LOGGED = {
	uniqueVisitors: 2,
	pageviews: 2,
	avgResponseTime: 10,
	totalWallTime: 60,
};
/** What is left of the one request before request logs were turned off. */
const EARLIER = {
	uniqueVisitors: 1,
	pageviews: 1,
	avgResponseTime: 1000,
	totalWallTime: 1000,
};

describe("a project with request logs off", () => {
	it("has the same sums as with full logs", async () => {
		expect(await get(`/projects/${full}/analytics/summary`)).toEqual({
			requestLogs: "full",
			summary: { ...KNOWN, ...LOGGED },
		});
		expect(await get(`/projects/${off}/analytics/summary`)).toEqual({
			requestLogs: "off",
			summary: { ...KNOWN, ...EARLIER },
		});
	});

	it.each(["requests", "errors", "bandwidth", "cpuTime"])(
		"has the same chart of %s",
		async (metric) => {
			const path = `analytics/timeseries?metric=${metric}`;
			const expected = await get(`/projects/${full}/${path}`);
			expect(expected.data.some((point) => point.value > 0)).toBe(true);
			expect(await get(`/projects/${off}/${path}`)).toEqual(expected);
		},
	);

	it("still shows the requests from before", async () => {
		for (const path of [
			"analytics/top-paths",
			"analytics/top-origins",
			"errors/recent",
			"request-logs",
		]) {
			expect(JSON.stringify(await get(`/projects/${off}/${path}`))).toMatch(
				/secret|referrer/,
			);
		}
		expect(await get(`/projects/${off}/request-logs`)).toMatchObject({
			requestLogs: "off",
			total: 1,
		});
	});

	it("knows only the class of a status code", async () => {
		expect(await get(`/projects/${off}/analytics/status-codes`)).toEqual({
			statusCodes: [
				{ statusCode: "2xx", count: 2 },
				{ statusCode: "4xx", count: 1 },
				{ statusCode: "500", count: 1 },
				{ statusCode: "5xx", count: 2 },
			],
		});
	});

	it("counts failures without a cause", async () => {
		const causes = { exception: 1, application: 1, platform: 1 };
		const zero = { cpuLimit: 0, memoryLimit: 0, timeout: 0 };
		const errors = await get(`/projects/${full}/errors`);
		expect(errors.summary).toEqual({
			totalRequests: 6,
			failedRequests: 3,
			failureRate: 0.5,
			causes: { ...causes, ...zero, unknown: 0 },
		});
		const offErrors = await get(`/projects/${off}/errors`);
		const offCauses = { exception: 0, application: 1, platform: 0 };
		expect(offErrors).toMatchObject({
			requestLogs: "off",
			summary: {
				totalRequests: 6,
				failedRequests: 3,
				failureRate: 0.5,
				causes: { ...offCauses, ...zero, unknown: 2 },
			},
		});
		expect(
			offErrors.timeseries.find(
				(point) => point.timestamp === hour.toISOString(),
			),
		).toMatchObject({ failedRequests: 3, unknown: 2 });
	});
});

describe("an organization", () => {
	it("adds up all projects", async () => {
		expect((await get(`/orgs/${mixed}/analytics/summary`)).summary).toEqual({
			uniqueVisitors: 3,
			pageviews: 3,
			avgResponseTime: 1060 / 7,
			totalWallTime: 1060,
			totalRequests: 12,
			errors: 8,
			totalBandwidth: "2200",
			totalRequestBytes: "200",
			totalResponseBytes: "2000",
			avgCpuTime: 2,
			totalCpuTime: 24,
		});
		const { data } = await get(
			`/orgs/${mixed}/analytics/timeseries?metric=requests`,
		);
		expect(Math.max(...data.map((point) => point.value))).toBe(12);
		expect(
			JSON.stringify(await get(`/orgs/${mixed}/analytics/status-codes`)),
		).toContain('{"statusCode":"2xx","count":2}');
	});

	it("compares its projects", async () => {
		const body = await get(`/orgs/${mixed}/analytics/projects`);
		const [ofFull, ofOff] = [full, off].map((id) =>
			body.projects.find((project) => project.id === id),
		);
		expect(ofFull).toMatchObject({
			requestLogs: "full",
			summary: { ...KNOWN, ...LOGGED },
		});
		expect(ofOff).toMatchObject({
			requestLogs: "off",
			summary: { ...KNOWN, ...EARLIER },
		});
		expect(ofOff?.series.requests).toEqual(ofFull?.series.requests);
	});
});

describe("the MCP tools and the agent", () => {
	const note = expect.stringContaining("Request logs are off") as string;

	it("say that request logs are off", async () => {
		const input = { projectId: off, timeRange: "24h", limit: 20 } as const;
		expect(await mcp.getRequestLogs(input)).toMatchObject({ total: 1, note });
		expect(
			await mcp.getRequestLogs({ ...input, projectId: full }),
		).not.toHaveProperty("note");
	});

	it("count the requests", async () => {
		const requests = async (projectId?: string) =>
			(
				await mcp.getAnalytics({
					organizationId: mixed,
					projectId,
					timeRange: "24h",
				})
			).requests;
		expect(await requests(full)).toEqual({
			total: 1,
			averageLatency: 10,
			errorRate: 100,
		});
		// One old row, and the counted ones.
		expect(await requests(off)).toEqual({
			total: 6,
			averageLatency: 1000,
			errorRate: 67,
			note,
		});
		expect(await requests()).toMatchObject({ total: 7, note });
	});
});

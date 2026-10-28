import { OpenAPIHono } from "@hono/zod-openapi";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

import {
	db,
	eq,
	LiveLogLevel,
	OrganizationPlan,
	OrganizationRole,
	tables,
} from "@meetploy/db";
import { resolveWorkerCpuLimitMs } from "@meetploy/shared";

import { projectErrorsRoutes } from "./project-errors.js";

import type { ServerTypes } from "@/vars.js";

const testApp = new OpenAPIHono<ServerTypes>();

testApp.use("/*", async (c, next) => {
	const userId = c.req.header("x-test-user-id");
	if (!userId) {
		throw new Error("Missing test user id");
	}
	c.set("user", {
		id: userId,
		name: "Errors test user",
		email: `${userId}@example.com`,
		emailVerified: true,
		createdAt: new Date(),
		updatedAt: new Date(),
		image: null,
	});
	c.set("session", null);
	await next();
});
testApp.route("/projects", projectErrorsRoutes);

const HOUR_MS = 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;

interface ErrorsBody {
	summary: {
		totalRequests: number;
		failedRequests: number;
		failureRate: number | null;
		causes: Record<string, number>;
	};
	timeseries: { timestamp: string; failedRequests: number }[];
	plan: string;
	cpuLimitMs: number | null;
}

interface RecentBody {
	failures: { id: string; cause: string; cpuTime: number | null }[];
}

interface IssuesBody {
	issues: {
		type: string | null;
		value: string;
		count: number;
		mechanism: string;
		culprit: string | null;
		events: { traceId: string | null }[];
		histogram: number[];
	}[];
	truncated: boolean;
}

describe("project errors", () => {
	const fixtureKey = crypto.randomUUID();
	const failureHour = new Date(Math.floor(Date.now() / HOUR_MS) * HOUR_MS);
	failureHour.setTime(failureHour.getTime() - 3 * HOUR_MS);
	let memberId: string;
	let outsiderId: string;
	let organizationId: string;
	let projectId: string;
	let deploymentId: string;

	beforeAll(async () => {
		const [member, outsider] = await db
			.insert(tables.user)
			.values([
				{ email: `errors-member-${fixtureKey}@example.com` },
				{ email: `errors-outsider-${fixtureKey}@example.com` },
			])
			.returning();
		memberId = member.id;
		outsiderId = outsider.id;

		const [organization] = await db
			.insert(tables.organization)
			.values({
				name: `Errors ${fixtureKey}`,
				plan: OrganizationPlan.PRO,
			})
			.returning();
		organizationId = organization.id;

		await db.insert(tables.userOrganization).values({
			userId: memberId,
			organizationId,
			role: OrganizationRole.DEVELOPER,
		});

		const [project] = await db
			.insert(tables.project)
			.values({
				name: `Errors ${fixtureKey}`,
				organizationId,
				deploymentUrl: `errors-${fixtureKey}`,
			})
			.returning();
		projectId = project.id;

		const [deployment] = await db
			.insert(tables.deployment)
			.values({
				projectId,
				commitSha: "errors-commit",
				url: `errors-${fixtureKey}--commit`,
			})
			.returning();
		deploymentId = deployment.id;

		await db
			.update(tables.project)
			.set({ latestDeploymentId: deploymentId })
			.where(eq(tables.project.id, projectId));

		await db.insert(tables.projectAnalyticsHourly).values({
			projectId,
			deploymentId,
			periodStart: failureHour,
			totalRequests: 100,
			failedRequests: 6,
			failedCpuLimit: 3,
			failedTimeout: 1,
			failedApplication: 2,
			processedAt: new Date(),
		});

		const log = (
			id: string,
			timestamp: Date,
			statusCode: number,
			outcome: string | null,
		) => ({
			id: `${id}-${fixtureKey}`,
			deploymentId,
			method: "POST",
			path: `/${id}`,
			url: `https://errors.example.test/${id}`,
			headers: {},
			statusCode,
			outcome,
			cpuTime: 1200,
			wallTime: 1500,
			timestamp,
		});
		await db
			.insert(tables.requestLog)
			.values([
				log(
					"cpu",
					new Date(failureHour.getTime() + 10 * MINUTE_MS),
					503,
					"exceededCpu",
				),
				log("app", new Date(failureHour.getTime() + 20 * MINUTE_MS), 500, "ok"),
				log(
					"fine",
					new Date(failureHour.getTime() + 30 * MINUTE_MS),
					200,
					"ok",
				),
				log("fresh", new Date(Date.now() - MINUTE_MS), 502, null),
				log("unrolled", new Date(Date.now() - 10 * HOUR_MS), 500, "ok"),
			]);

		const stack = (line: number) =>
			[
				`    at readUserName (sites/${projectId}/${deploymentId}/index.js:${String(line)}:15)`,
				`    at Object.fetch (sites/${projectId}/${deploymentId}/index.js:${String(line + 80)}:29)`,
				"    at Object.fetch (__ploy_wrapper.js:199:17)",
			].join("\n");
		const errorLog = (
			id: string,
			minutesAgo: number,
			message: string,
			metadata: Record<string, unknown>,
		) => ({
			id: `${id}-${fixtureKey}`,
			deploymentId,
			requestUrl: `https://errors.example.test/${id}`,
			level: LiveLogLevel.ERROR,
			message: { message },
			metadata,
			timestamp: new Date(Date.now() - minutesAgo * MINUTE_MS),
			traceId: `trace-${id}`,
		});
		const typeError = {
			source: "worker",
			exception: {
				name: "TypeError",
				message: "Cannot read properties of undefined (reading 'profile')",
			},
		};
		await db.insert(tables.liveLog).values([
			errorLog(
				"read-1",
				30,
				`TypeError Cannot read properties of undefined (reading 'profile') ${stack(1004)}`,
				typeError,
			),
			errorLog(
				"read-2",
				5,
				`TypeError Cannot read properties of undefined (reading 'profile') ${stack(1104)}`,
				typeError,
			),
			errorLog(
				"read-dispatcher",
				5,
				"TypeError Cannot read properties of undefined (reading 'profile')     at async serve.js:5129:18",
				{ source: "dispatcher" },
			),
			errorLog("webhook", 2, "Webhook wh_1 rejected: signature mismatch", {
				source: "worker",
			}),
			errorLog("old", 48 * 60, "Too old to count", { source: "worker" }),
		]);
	});

	afterAll(async () => {
		await db
			.delete(tables.liveLog)
			.where(eq(tables.liveLog.deploymentId, deploymentId));
		await db
			.delete(tables.requestLog)
			.where(eq(tables.requestLog.deploymentId, deploymentId));
		await db
			.delete(tables.projectAnalyticsHourly)
			.where(eq(tables.projectAnalyticsHourly.projectId, projectId));
		await db
			.delete(tables.organization)
			.where(eq(tables.organization.id, organizationId));
		for (const userId of [memberId, outsiderId]) {
			await db.delete(tables.user).where(eq(tables.user.id, userId));
		}
	});

	test("summarizes failures by cause with the plan's CPU limit", async () => {
		const response = await testApp.request(
			`/projects/${projectId}/errors?timeRange=24h`,
			{ headers: { "x-test-user-id": memberId } },
		);
		expect(response.status).toBe(200);
		const body = (await response.json()) as ErrorsBody;

		expect(body.summary).toEqual({
			totalRequests: 100,
			failedRequests: 6,
			failureRate: 0.06,
			causes: {
				cpuLimit: 3,
				memoryLimit: 0,
				exception: 0,
				timeout: 1,
				application: 2,
				platform: 0,
			},
		});
		expect(body.plan).toBe("pro");
		expect(body.cpuLimitMs).toBe(
			resolveWorkerCpuLimitMs("pro", process.env) ?? null,
		);
		const hour = body.timeseries.find(
			(point) => point.timestamp === failureHour.toISOString(),
		);
		expect(hour?.failedRequests).toBe(6);
	});

	test("lists recent failures from failing hours and the last minutes", async () => {
		const response = await testApp.request(
			`/projects/${projectId}/errors/recent?timeRange=24h`,
			{ headers: { "x-test-user-id": memberId } },
		);
		expect(response.status).toBe(200);
		const body = (await response.json()) as RecentBody;

		expect(body.failures.map(({ id, cause }) => [id, cause])).toEqual([
			[`fresh-${fixtureKey}`, "application"],
			[`app-${fixtureKey}`, "application"],
			[`cpu-${fixtureKey}`, "cpuLimit"],
		]);
		expect(body.failures[2]?.cpuTime).toBe(1200);
	});

	test("groups the project's errors into issues by stack trace", async () => {
		const response = await testApp.request(
			`/projects/${projectId}/errors/issues?timeRange=24h`,
			{ headers: { "x-test-user-id": memberId } },
		);
		expect(response.status).toBe(200);
		const body = (await response.json()) as IssuesBody;

		expect(body.truncated).toBe(false);
		expect(
			body.issues.map(({ type, value, count, mechanism }) => ({
				type,
				value,
				count,
				mechanism,
			})),
		).toEqual([
			{
				type: null,
				value: "Webhook wh_1 rejected: signature mismatch",
				count: 1,
				mechanism: "console",
			},
			{
				type: "TypeError",
				value: "Cannot read properties of undefined (reading 'profile')",
				count: 2,
				mechanism: "uncaught",
			},
		]);
		const typeError = body.issues[1];
		expect(typeError?.culprit).toBe("readUserName (index.js:1104)");
		expect(typeError?.events.map((event) => event.traceId)).toEqual([
			"trace-read-2",
			"trace-read-1",
		]);
		expect(typeError?.histogram).toHaveLength(24);
		expect(typeError?.histogram.reduce((sum, n) => sum + n, 0)).toBe(2);
	});

	test.each([
		"/errors?timeRange=24h",
		"/errors/recent?timeRange=24h",
		"/errors/issues?timeRange=24h",
	])("hides %s from non-members", async (path) => {
		const response = await testApp.request(`/projects/${projectId}${path}`, {
			headers: { "x-test-user-id": outsiderId },
		});
		expect(response.status).toBe(404);
	});
});

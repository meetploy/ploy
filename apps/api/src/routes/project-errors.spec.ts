import { OpenAPIHono } from "@hono/zod-openapi";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

import {
	db,
	eq,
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
	});

	afterAll(async () => {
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

	test.each(["/errors?timeRange=24h", "/errors/recent?timeRange=24h"])(
		"hides %s from non-members",
		async (path) => {
			const response = await testApp.request(`/projects/${projectId}${path}`, {
				headers: { "x-test-user-id": outsiderId },
			});
			expect(response.status).toBe(404);
		},
	);
});

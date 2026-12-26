import { randomUUID } from "node:crypto";

import { OpenAPIHono } from "@hono/zod-openapi";
import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	it,
	vi,
} from "vitest";

import {
	db,
	eq,
	inArray,
	LiveLogLevel,
	OrganizationRole,
	RequestLogs,
	sql,
	tables,
} from "@meetploy/db";
import { createMcpTools } from "@meetploy/mcp";
import { insertAnonymousLiveLogs } from "@meetploy/tools";

import { deployments } from "./deployments.js";
import { projectErrorsRoutes } from "./project-errors.js";
import { projects } from "./projects.js";

import type { ServerTypes } from "@/vars.js";

const HOUR = new Date("2026-03-01T10:00:00.000Z");
const MESSAGES = Array.from({ length: 12 }, (_, index) => `line ${index}`);

const organizationId = randomUUID();
const userId = randomUUID();
const off = { projectId: randomUUID(), deploymentId: randomUUID() };
const full = { projectId: randomUUID(), deploymentId: randomUUID() };

const app = new OpenAPIHono<ServerTypes>();
app.use("*", async (c, next) => {
	c.set("user", { id: userId } as ServerTypes["Variables"]["user"]);
	await next();
});
app.route("/projects", projects);
app.route("/projects", projectErrorsRoutes);
app.route("/deployments", deployments);

interface Logs {
	logs: { message: { message: string } | string; timestamp: string }[];
	total: number;
}

async function read(path: string) {
	const response = await app.request(path);
	expect(response.status).toBe(200);
	const { logs, total } = (await response.json()) as Logs;
	return { messages: logs.map(({ message }) => text(message)), total };
}

const text = (message: unknown) =>
	typeof message === "string"
		? message
		: (message as { message: string }).message;

beforeAll(async () => {
	await db
		.insert(tables.organization)
		.values({ id: organizationId, name: "Fixture" });
	await db
		.insert(tables.user)
		.values({ id: userId, name: "Member", email: `${userId}@example.test` });
	await db.insert(tables.userOrganization).values({
		userId,
		organizationId,
		role: OrganizationRole.DEVELOPER,
	});
	for (const [target, requestLogs] of [
		[off, RequestLogs.OFF],
		[full, RequestLogs.FULL],
	] as const) {
		await db.insert(tables.project).values({
			id: target.projectId,
			name: target.projectId,
			organizationId,
			deploymentUrl: target.projectId,
			latestDeploymentId: target.deploymentId,
			requestLogs,
		});
		await db.insert(tables.deployment).values({
			id: target.deploymentId,
			projectId: target.projectId,
			commitSha: "abc123",
			commitMessage: "test",
			branch: "main",
			sanitizedBranch: "main",
			url: target.projectId,
		});
	}
	await db.transaction((tx) =>
		insertAnonymousLiveLogs(
			tx,
			MESSAGES.map((message) => ({
				deploymentId: off.deploymentId,
				level: LiveLogLevel.ERROR,
				message: { message },
				timestamp: HOUR,
			})),
		),
	);
	// Moves the first lines behind the others in the table.
	await db.execute(
		sql`update live_log set metadata = '{}' where deployment_id = ${off.deploymentId} and sequence <= 6`,
	);
	await db.insert(tables.liveLog).values(
		[0, 50].map((minute) => ({
			deploymentId: full.deploymentId,
			requestUrl: "https://app.example.test/",
			message: { message: `minute ${minute}` },
			timestamp: new Date(HOUR.getTime() + minute * 60_000),
		})),
	);
});

afterEach(() => {
	vi.useRealTimers();
});

afterAll(async () => {
	const ids = [off.deploymentId, full.deploymentId];
	await db
		.delete(tables.liveLog)
		.where(inArray(tables.liveLog.deploymentId, ids));
	await db
		.delete(tables.liveLogSequence)
		.where(inArray(tables.liveLogSequence.deploymentId, ids));
	await db
		.delete(tables.projectAnalyticsHourly)
		.where(inArray(tables.projectAnalyticsHourly.deploymentId, ids));
	await db
		.delete(tables.organization)
		.where(eq(tables.organization.id, organizationId));
	await db.delete(tables.user).where(eq(tables.user.id, userId));
});

describe("console lines that only know their hour", () => {
	it("are read in the order they were written", async () => {
		expect(
			(await read(`/projects/${off.projectId}/live-logs?limit=5`)).messages,
		).toEqual(MESSAGES.slice(-5));
		expect(
			(await read(`/deployments/${off.deploymentId}/live-logs?limit=5`))
				.messages,
		).toEqual(MESSAGES.slice(0, 5));
	});

	it("belong to every time range that touches their hour", async () => {
		vi.useFakeTimers({
			toFake: ["Date"],
			now: HOUR.getTime() + 55 * 60_000,
		});
		for (const path of [
			`/projects/${off.projectId}`,
			`/deployments/${off.deploymentId}`,
		]) {
			expect(await read(`${path}/live-logs?timeRange=30m`)).toEqual({
				messages: MESSAGES,
				total: MESSAGES.length,
			});
		}
		for (const path of [
			`/projects/${full.projectId}`,
			`/deployments/${full.deploymentId}`,
		]) {
			expect(await read(`${path}/live-logs?timeRange=30m`)).toEqual({
				messages: ["minute 50"],
				total: 1,
			});
		}

		const mcp = createMcpTools({
			userId,
			organizationIds: [organizationId],
			db,
		} as Parameters<typeof createMcpTools>[0]);
		const { logs } = await mcp.getLiveLogs({
			projectId: off.projectId,
			timeRange: "30m",
			limit: 3,
		});
		expect(logs.map(({ message }) => text(message))).toEqual(
			MESSAGES.slice(-3).reverse(),
		);

		vi.setSystemTime(HOUR.getTime() + 65 * 60_000);
		const analytics = await mcp.getAnalytics({
			organizationId,
			timeRange: "1h",
		});
		expect(analytics.logs.total).toBe(MESSAGES.length + 1);
	});

	it("are found as issues, the newest first and without a path", async () => {
		vi.useFakeTimers({
			toFake: ["Date"],
			now: HOUR.getTime() + 55 * 60_000,
		});
		const response = await app.request(
			`/projects/${off.projectId}/errors/issues?timeRange=24h`,
		);
		expect(response.status).toBe(200);
		const body = (await response.json()) as {
			issues: { paths: unknown[]; firstSeen: string }[];
			pathCount: number | null;
		};
		expect(body.issues.length).toBeGreaterThan(0);
		expect(body.pathCount).toBeNull();
		for (const issue of body.issues) {
			expect(issue.paths).toEqual([]);
			expect(issue.firstSeen).toBe(HOUR.toISOString());
		}
	});
});

import { randomUUID } from "node:crypto";

import { OpenAPIHono } from "@hono/zod-openapi";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { closeDatabase, CronExecutionStatus, db, tables } from "@meetploy/db";
import { fullHour } from "@meetploy/shared";

import cronRoutes from "./crons.js";
import { organization } from "./organization.js";

import type { ServerTypes } from "@/vars.js";

const database = await vi.hoisted(async () => {
	const { createThrowawayDatabase } = await import(
		"@meetploy/db/testing/throwaway-database"
	);
	return await createThrowawayDatabase();
});

const ids = {
	user: randomUUID(),
	organization: randomUUID(),
	project: randomUUID(),
	binding: randomUUID(),
};
const MINUTE = 60_000;
const NOW = new Date("2026-12-26T10:50:20.500Z");

const app = new OpenAPIHono<ServerTypes>();
app.use("*", async (c, next) => {
	c.set("user", { id: ids.user } as ServerTypes["Variables"]["user"]);
	await next();
});
app.route("/projects", cronRoutes);
app.route("/organizations", organization);

const ago = (minutes: number) => new Date(NOW.getTime() - minutes * MINUTE);

beforeAll(async () => {
	vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
	await db.insert(tables.user).values({
		id: ids.user,
		name: "Test",
		email: `${ids.user}@example.test`,
		emailVerified: true,
	});
	await db
		.insert(tables.organization)
		.values({ id: ids.organization, name: "Test" });
	await db
		.insert(tables.userOrganization)
		.values({ userId: ids.user, organizationId: ids.organization });
	await db.insert(tables.project).values({
		id: ids.project,
		name: "test",
		organizationId: ids.organization,
		deploymentUrl: ids.project,
	});
	await db.insert(tables.projectCronBinding).values({
		id: ids.binding,
		projectId: ids.project,
		bindingName: "CLEANUP",
		cronExpression: "* * * * *",
	});
	const run = (id: string, triggeredAt: Date) => ({
		id,
		projectCronBindingId: ids.binding,
		bindingName: "CLEANUP",
		cronExpression: "* * * * *",
		status: CronExecutionStatus.COMPLETED,
		scheduledTime: triggeredAt,
		triggeredAt,
		completedAt: triggeredAt,
		durationMs: 40,
	});
	await db.insert(tables.cronExecution).values([
		run("exact-new", ago(5)),
		run("exact-old", ago(20)),
		// Two that ran 5 minutes ago, and one of the hour before.
		run("off-a", fullHour(NOW)),
		run("off-b", fullHour(NOW)),
		run("off-old", fullHour(ago(60))),
	]);
});

afterAll(async () => {
	vi.useRealTimers();
	await closeDatabase();
	await database.drop();
});

describe.each([
	["project", `/projects/${ids.project}`],
	["organization", `/organizations/${ids.organization}`],
])("the cron runs of a %s", (_name, path) => {
	async function list(query: string): Promise<string[]> {
		const response = await app.request(
			`${path}/crons/${ids.binding}/executions?${query}`,
		);
		expect(response.status).toBe(200);
		const { executions } = (await response.json()) as {
			executions: { id: string }[];
		};
		return executions.map(({ id }) => id);
	}

	it("are found by the time they ran if they are stored under their full hour", async () => {
		expect(await list("since=15m")).toEqual(["exact-new", "off-b", "off-a"]);
	});

	it("are paged without a gap within an hour", async () => {
		const pages = [];
		for (const offset of [0, 1, 2, 3, 4]) {
			pages.push(...(await list(`limit=1&offset=${offset}`)));
		}
		expect(pages).toEqual([
			"exact-new",
			"exact-old",
			"off-b",
			"off-a",
			"off-old",
		]);
	});
});

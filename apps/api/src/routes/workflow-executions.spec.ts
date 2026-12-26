import { randomUUID } from "node:crypto";

import { OpenAPIHono } from "@hono/zod-openapi";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import {
	closeDatabase,
	db,
	tables,
	WorkflowExecutionStatus,
} from "@meetploy/db";
import { fullHour } from "@meetploy/shared";

import workflowRoutes from "./workflows.js";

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
	workflow: randomUUID(),
};
const MINUTE = 60_000;
const NOW = new Date("2026-12-26T10:50:20.500Z");

const app = new OpenAPIHono<ServerTypes>();
app.use("*", async (c, next) => {
	c.set("user", { id: ids.user } as ServerTypes["Variables"]["user"]);
	await next();
});
app.route("/", workflowRoutes);

interface Listed {
	id: string;
	createdAt: string;
	durationMs: number | null;
}

async function list(query: string) {
	const response = await app.request(
		`/${ids.project}/workflows/${ids.workflow}/executions?${query}`,
	);
	expect(response.status).toBe(200);
	return (await response.json()) as { executions: Listed[]; total: number };
}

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
	await db.insert(tables.workflow).values({
		id: ids.workflow,
		name: "fulfil",
		organizationId: ids.organization,
	});
	await db.insert(tables.projectWorkflowBinding).values({
		projectId: ids.project,
		workflowId: ids.workflow,
		bindingName: "FULFIL",
	});
	const run = (id: string, startedAt: Date, completedAt: Date) => ({
		id,
		workflowId: ids.workflow,
		sourceProjectId: ids.project,
		workflowName: "fulfil",
		status: WorkflowExecutionStatus.COMPLETED,
		createdAt: startedAt,
		startedAt,
		completedAt,
	});
	await db.insert(tables.workflowExecution).values([
		run("exact-new", ago(5), ago(4)),
		run("exact-old", ago(20), ago(19)),
		// Two that ran 5 minutes ago, and one of the hour before.
		run("off-a", fullHour(NOW), fullHour(NOW)),
		run("off-b", fullHour(NOW), fullHour(NOW)),
		run("off-old", fullHour(ago(60)), fullHour(ago(60))),
	]);
});

afterAll(async () => {
	vi.useRealTimers();
	await closeDatabase();
	await database.drop();
});

it("finds runs that are stored under their full hour by the time they ran", async () => {
	const { executions, total } = await list("since=15m");
	expect(executions.map(({ id }) => id)).toEqual([
		"exact-new",
		"off-b",
		"off-a",
	]);
	expect(total).toBe(3);
});

it("pages through runs of the same hour without a gap", async () => {
	const pages = [];
	for (const offset of [0, 1, 2, 3, 4]) {
		pages.push(...(await list(`limit=1&offset=${offset}`)).executions);
	}
	expect(pages.map(({ id }) => id)).toEqual([
		"exact-new",
		"exact-old",
		"off-b",
		"off-a",
		"off-old",
	]);
});

it("does not claim a duration it cannot know", async () => {
	const { executions } = await list("");
	expect(
		Object.fromEntries(executions.map((run) => [run.id, run.durationMs])),
	).toEqual({
		"exact-new": MINUTE,
		"exact-old": MINUTE,
		"off-a": null,
		"off-b": null,
		"off-old": null,
	});
});

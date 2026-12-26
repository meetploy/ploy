import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, expect, it } from "vitest";

import { db, eq, RequestLogs, tables } from "@meetploy/db";

import { resolveAuthAnalyticsRuntime } from "./analytics-identity.js";

const id = `auth-analytics-${randomUUID()}`;
const origin = "https://app.example.com";

beforeAll(async () => {
	await db.insert(tables.organization).values({ id, name: "Fixture" });
	await db.insert(tables.project).values({
		id,
		name: "fixture",
		organizationId: id,
		deploymentUrl: id,
	});
	await db.insert(tables.productAnalyticsConfig).values({
		projectId: id,
		enabled: true,
		authIdentityEnabled: true,
		pseudonymSecret: "secret",
		allowedOrigins: [origin],
		eventSchemas: [],
	});
});

afterAll(async () => {
	await db.delete(tables.project).where(eq(tables.project.id, id));
	await db.delete(tables.organization).where(eq(tables.organization.id, id));
});

it.each([
	[RequestLogs.FULL, true],
	[RequestLogs.OFF, false],
])("links sign-ins to analytics with request logs %s: %s", async (...args) => {
	const [requestLogs, linked] = args;
	await db
		.update(tables.project)
		.set({ requestLogs })
		.where(eq(tables.project.id, id));
	const runtime = await resolveAuthAnalyticsRuntime(id, origin);
	expect(runtime !== undefined).toBe(linked);
});

import { OpenAPIHono } from "@hono/zod-openapi";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";

import { db, eq, OrganizationPlan, tables } from "@meetploy/db";

import adminOrganizations from "./admin-organizations.js";

import type { ServerTypes } from "@/vars.js";

const key = crypto.randomUUID().slice(0, 8);
const ADMIN_EMAIL = `retention-platform-admin-${key}@example.com`;

const testApp = new OpenAPIHono<ServerTypes>();
testApp.onError((error, c) =>
	c.json(
		{ message: error.message },
		"status" in error ? (error.status as 400) : 500,
	),
);
testApp.use("/*", async (c, next) => {
	const userId = c.req.header("x-test-user-id");
	if (!userId) {
		throw new Error("Missing test user id");
	}
	const user = await db.query.user.findFirst({ where: { id: { eq: userId } } });
	c.set("user", {
		id: userId,
		name: "Retention test user",
		email: user?.email ?? `${userId}@example.com`,
		emailVerified: true,
		createdAt: new Date(),
		updatedAt: new Date(),
		image: null,
	});
	c.set("session", null);
	await next();
});
testApp.route("/admin", adminOrganizations);

function call(userId: string, method: string, path: string, body?: unknown) {
	return testApp.request(path, {
		method,
		headers: { "x-test-user-id": userId, "Content-Type": "application/json" },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
}

describe("admin organization log retention", () => {
	let adminId: string;
	let memberId: string;
	let organizationId: string;

	beforeAll(async () => {
		vi.stubEnv("ADMIN_FULL_ACCESS_EMAILS", ADMIN_EMAIL);
		const [admin, member] = await db
			.insert(tables.user)
			.values([
				{ email: ADMIN_EMAIL },
				{ email: `retention-member-${key}@example.com` },
			])
			.returning();
		adminId = admin.id;
		memberId = member.id;

		const [org] = await db
			.insert(tables.organization)
			.values({
				name: `Retention Routes ${key}`,
				plan: OrganizationPlan.ENTERPRISE,
			})
			.returning();
		organizationId = org.id;
	});

	afterAll(async () => {
		vi.unstubAllEnvs();
		await db
			.delete(tables.organization)
			.where(eq(tables.organization.id, organizationId));
		for (const id of [adminId, memberId]) {
			await db.delete(tables.user).where(eq(tables.user.id, id));
		}
	});

	const path = () => `/admin/organizations/${organizationId}/log-retention`;

	test("shows the plan default until an override is set", async () => {
		const response = await call(
			adminId,
			"GET",
			`/admin/organizations/${organizationId}`,
		);
		expect(response.status).toBe(200);
		const { organization } = (await response.json()) as {
			organization: { logRetention: unknown };
		};
		expect(organization.logRetention).toEqual({
			days: 365,
			planDefaultDays: 365,
			overrideDays: null,
		});
	});

	test("sets and clears an override", async () => {
		const set = await call(adminId, "PATCH", path(), { days: 730 });
		expect(set.status).toBe(200);
		expect(
			((await set.json()) as { organization: { logRetention: unknown } })
				.organization.logRetention,
		).toEqual({ days: 730, planDefaultDays: 365, overrideDays: 730 });

		const cleared = await call(adminId, "PATCH", path(), { days: null });
		expect(cleared.status).toBe(200);
		const row = await db.query.organization.findFirst({
			where: { id: { eq: organizationId } },
			columns: { logRetentionDays: true },
		});
		expect(row?.logRetentionDays).toBeNull();
	});

	test.each([0, 3651, 1.5])("rejects %j days", async (days) => {
		const response = await call(adminId, "PATCH", path(), { days });
		expect(response.status).toBe(400);
	});

	test("is restricted to platform admins", async () => {
		const response = await call(memberId, "PATCH", path(), { days: 30 });
		expect(response.status).toBe(403);
	});
});

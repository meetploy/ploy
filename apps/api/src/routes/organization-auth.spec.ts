import { OpenAPIHono } from "@hono/zod-openapi";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

import {
	AuthProvider,
	db,
	eq,
	OrganizationRole,
	sql,
	tables,
} from "@meetploy/db";

import organization from "./organization.js";

import type { ServerTypes } from "@/vars.js";

const testApp = new OpenAPIHono<ServerTypes>();

testApp.use("/*", async (c, next) => {
	const userId = c.req.header("x-test-user-id");
	if (!userId) {
		throw new Error("Missing test user id");
	}
	c.set("user", {
		id: userId,
		name: "Auth settings test user",
		email: `${userId}@example.com`,
		emailVerified: true,
		createdAt: new Date(),
		updatedAt: new Date(),
		image: null,
	});
	c.set("session", null);
	await next();
});
testApp.route("/orgs", organization);

interface AuthBindingBody {
	authBinding: {
		passwordEnabled: boolean;
		passkeyEnabled: boolean;
		sessionExpiry: number;
		providers: {
			provider: string;
			enabled: boolean;
			clientId: string;
			hasClientSecret: boolean;
		}[];
	};
}

describe("organization auth binding settings", () => {
	const key = crypto.randomUUID();
	let adminId: string;
	let developerId: string;
	let organizationId: string;
	let authBindingId: string;

	const patch = (userId: string, body: unknown) =>
		testApp.request(`/orgs/${organizationId}/auth-bindings/${authBindingId}`, {
			method: "PATCH",
			headers: { "x-test-user-id": userId, "Content-Type": "application/json" },
			body: JSON.stringify(body),
		});

	beforeAll(async () => {
		const [admin, developer] = await db
			.insert(tables.user)
			.values([
				{ email: `auth-admin-${key}@example.com` },
				{ email: `auth-dev-${key}@example.com` },
			])
			.returning();
		adminId = admin.id;
		developerId = developer.id;

		const [org] = await db
			.insert(tables.organization)
			.values({ name: `Auth ${key}` })
			.returning();
		organizationId = org.id;
		await db.insert(tables.userOrganization).values([
			{ userId: adminId, organizationId, role: OrganizationRole.ADMIN },
			{ userId: developerId, organizationId, role: OrganizationRole.DEVELOPER },
		]);

		const [project] = await db
			.insert(tables.project)
			.values({
				name: `Auth ${key}`,
				organizationId,
				deploymentUrl: `auth-${key}`,
			})
			.returning();
		const [database] = await db
			.insert(tables.database)
			.values({ name: `auth_${key}`, organizationId, region: "us-central1" })
			.returning();
		const [binding] = await db
			.insert(tables.projectAuthBinding)
			.values({
				projectId: project.id,
				databaseId: database.id,
				bindingName: "AUTH_DB",
				jwtSecret: "secret",
			})
			.returning();
		authBindingId = binding.id;
	});

	afterAll(async () => {
		await db
			.delete(tables.organization)
			.where(eq(tables.organization.id, organizationId));
		for (const userId of [adminId, developerId]) {
			await db.delete(tables.user).where(eq(tables.user.id, userId));
		}
	});

	test("admins enable a provider; the secret is encrypted and never returned", async () => {
		const response = await patch(adminId, {
			passkeyEnabled: true,
			sessionExpiry: 86400,
			providers: {
				github: {
					enabled: true,
					clientId: "gh-client",
					clientSecret: "gh-secret-value",
				},
			},
		});
		expect(response.status).toBe(200);
		const text = await response.text();
		expect(text).not.toContain("gh-secret-value");
		const { authBinding } = JSON.parse(text) as AuthBindingBody;
		expect(authBinding).toMatchObject({
			passwordEnabled: true,
			passkeyEnabled: true,
			sessionExpiry: 86400,
		});
		expect(authBinding.providers.find((p) => p.provider === "github")).toEqual({
			provider: "github",
			enabled: true,
			clientId: "gh-client",
			hasClientSecret: true,
			teamId: null,
			keyId: null,
		});

		const raw = await db.execute<{ client_secret: string }>(
			sql`SELECT client_secret FROM project_auth_provider WHERE auth_binding_id = ${authBindingId}`,
		);
		expect(raw.rows[0]?.client_secret).toMatch(/^ploy:v1:/);
	});

	test("keeps a saved secret when only toggling", async () => {
		const off = await patch(adminId, {
			providers: { github: { enabled: false } },
		});
		expect(off.status).toBe(200);
		const on = await patch(adminId, {
			providers: { github: { enabled: true } },
		});
		expect(on.status).toBe(200);
		const row = await db.query.projectAuthProvider.findFirst({
			where: { authBindingId, provider: AuthProvider.GITHUB },
		});
		expect(row?.clientSecret).toBe("gh-secret-value");
	});

	test("rejects enabling Apple without its team and key IDs", async () => {
		const response = await patch(adminId, {
			providers: {
				apple: {
					enabled: true,
					clientId: "com.example.web",
					clientSecret: "k",
				},
			},
		});
		expect(response.status).toBe(400);
	});

	test("requires at least one sign-in method", async () => {
		const response = await patch(adminId, {
			passwordEnabled: false,
			passkeyEnabled: false,
			providers: { github: { enabled: false } },
		});
		expect(response.status).toBe(400);
	});

	test("developers cannot change auth settings", async () => {
		const response = await patch(developerId, { passwordEnabled: false });
		expect(response.status).toBe(403);
	});
});

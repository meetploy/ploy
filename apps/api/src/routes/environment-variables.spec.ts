import { OpenAPIHono } from "@hono/zod-openapi";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { db, eq, OrganizationRole, tables } from "@meetploy/db";

import environmentVariables from "./environment-variables.js";

import type { ServerTypes } from "@/vars.js";

interface PublicVariable {
	id: string;
	key: string;
	value?: string;
	version: string | null;
}

const suffix = crypto.randomUUID();
let userId: string;
let organizationId: string;
let projectId: string;

const app = new OpenAPIHono<ServerTypes>();
app.use("/*", async (c, next) => {
	c.set("user", {
		id: userId,
		name: "Config version test user",
		email: `config-version-${suffix}@example.com`,
		emailVerified: true,
		createdAt: new Date(),
		updatedAt: new Date(),
		image: null,
	});
	c.set("session", null);
	await next();
});
app.route("/", environmentVariables);

async function send(
	method: string,
	path: string,
	body?: Record<string, string>,
): Promise<PublicVariable> {
	const response = await app.request(`/${projectId}${path}`, {
		method,
		headers: { "Content-Type": "application/json" },
		body: body && JSON.stringify(body),
	});
	expect(response.ok).toBe(true);
	return ((await response.json()) as { variable: PublicVariable }).variable;
}

async function stored(key: string): Promise<PublicVariable | undefined> {
	const response = await app.request(`/${projectId}`);
	const { variables } = (await response.json()) as {
		variables: PublicVariable[];
	};
	return variables.find((variable) => variable.key === key);
}

describe("environment variable versions", () => {
	beforeAll(async () => {
		const [user] = await db
			.insert(tables.user)
			.values({ email: `config-version-${suffix}@example.com` })
			.returning();
		userId = user.id;
		const [organization] = await db
			.insert(tables.organization)
			.values({ name: `config-version-${suffix}` })
			.returning();
		organizationId = organization.id;
		await db.insert(tables.userOrganization).values({
			userId,
			organizationId,
			role: OrganizationRole.OWNER,
		});
		const [project] = await db
			.insert(tables.project)
			.values({
				name: "config-version",
				organizationId,
				deploymentUrl: `config-version-${suffix}`,
			})
			.returning();
		projectId = project.id;
	});

	afterAll(async () => {
		await db.delete(tables.project).where(eq(tables.project.id, projectId));
		await db
			.delete(tables.organization)
			.where(eq(tables.organization.id, organizationId));
		await db.delete(tables.user).where(eq(tables.user.id, userId));
	});

	test("returns the version of each write and never the secret", async () => {
		const created = await send("POST", "", { key: "ROTATED", value: "one" });
		expect(created.version).toEqual(expect.any(String));
		expect(created.value).toBeUndefined();
		expect((await stored("ROTATED"))?.version).toBe(created.version);

		// The same bytes written again are a new write: a value changed and
		// changed back cannot pass as untouched.
		const again = await send("PATCH", `/${created.id}`, { value: "one" });
		expect(again.version).not.toBe(created.version);
		expect((await stored("ROTATED"))?.version).toBe(again.version);

		const renamed = await send("PATCH", `/${created.id}`, { key: "RENAMED" });
		expect(renamed.version).not.toBe(again.version);
	});

	test("does not reuse a version after delete and recreate", async () => {
		const first = await send("POST", "", { key: "RECREATED", value: "one" });
		await send("DELETE", `/${first.id}`);
		const second = await send("POST", "", { key: "RECREATED", value: "one" });
		expect(second.version).not.toBe(first.version);
	});

	test("reports null for a value written without a version", async () => {
		await db
			.insert(tables.environmentVariable)
			.values({ projectId, key: "LEGACY", value: "old" });
		expect(await stored("LEGACY")).toMatchObject({ version: null });
	});

	test("voids the version when a rolled-back API changes the value", async () => {
		const created = await send("POST", "", { key: "ROLLBACK", value: "new" });
		await new Promise((resolve) => setTimeout(resolve, 5));
		// What the API did before versions existed.
		await db
			.update(tables.environmentVariable)
			.set({ value: "written by the old API" })
			.where(eq(tables.environmentVariable.id, created.id));
		expect(await stored("ROLLBACK")).toMatchObject({ version: null });
	});
});

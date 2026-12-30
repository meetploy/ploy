import { randomBytes } from "node:crypto";

import { OpenAPIHono } from "@hono/zod-openapi";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";

import {
	closeDatabase,
	db,
	EnvironmentVariableKind,
	eq,
	OrganizationRole,
	sql,
	tables,
} from "@meetploy/db";

import environmentVariables from "./environment-variables.js";

import type { ServerTypes } from "@/vars.js";

// The trigger that sets versions is only in a migrated database.
const database = await vi.hoisted(async () => {
	const { createThrowawayDatabase } = await import(
		"@meetploy/db/testing/throwaway-database"
	);
	return await createThrowawayDatabase();
});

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

const request = async (
	method: string,
	path: string,
	body?: Record<string, string>,
) =>
	await app.request(`/${projectId}${path}`, {
		method,
		headers: { "Content-Type": "application/json" },
		body: body && JSON.stringify(body),
	});

async function send(
	...args: Parameters<typeof request>
): Promise<PublicVariable> {
	const response = await request(...args);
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
		await closeDatabase();
		await database.drop();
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

	test("reports null for a value stored before versions existed", async () => {
		const created = await send("POST", "", { key: "LEGACY", value: "old" });
		await db.execute(
			sql`alter table environment_variable disable trigger environment_variable_set_version`,
		);
		await db
			.update(tables.environmentVariable)
			.set({ version: null })
			.where(eq(tables.environmentVariable.id, created.id));
		await db.execute(
			sql`alter table environment_variable enable trigger environment_variable_set_version`,
		);
		expect(await stored("LEGACY")).toMatchObject({ version: null });
	});

	test("replaces the version when an older API writes in the same millisecond", async () => {
		const created = await send("POST", "", { key: "ROLLBACK", value: "new" });
		await db
			.update(tables.environmentVariable)
			.set({
				value: "written by the old API",
				updatedAt: sql`${tables.environmentVariable.updatedAt}`,
			})
			.where(eq(tables.environmentVariable.id, created.id));
		const after = await stored("ROLLBACK");
		expect(after?.version).toEqual(expect.any(String));
		expect(after?.version).not.toBe(created.version);
	});

	test("refuses to rename another variable onto a stored name", async () => {
		const target = await send("POST", "", { key: "TARGET", value: "one" });
		const other = await send("POST", "", { key: "OTHER", value: "two" });
		const renamed = await request("PATCH", `/${other.id}`, { key: "TARGET" });
		expect(renamed.status).toBe(409);
		expect((await stored("TARGET"))?.version).toBe(target.version);
		expect((await stored("OTHER"))?.version).toBe(other.version);
	});

	test("creates a name once when two requests race", async () => {
		const statuses = await Promise.all(
			["one", "two"].map(
				async (value) =>
					(await request("POST", "", { key: "RACE", value })).status,
			),
		);
		expect(statuses.sort()).toEqual([201, 409]);
	});

	/** Sends a request that reads the row before, and writes it after, a change. */
	async function requestDuring(
		change: Partial<typeof tables.environmentVariable.$inferInsert>,
		id: string,
		body: Record<string, string>,
	) {
		let response: ReturnType<typeof request> | undefined;
		await db.transaction(async (tx) => {
			await tx
				.update(tables.environmentVariable)
				.set(change)
				.where(eq(tables.environmentVariable.id, id));
			response = request("PATCH", `/${id}`, body);
			await vi.waitFor(
				async () => {
					const { rows } = await db.execute(
						sql`select from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
					);
					expect(rows).toHaveLength(1);
				},
				{ timeout: 5000 },
			);
		});
		return await response!;
	}

	test("does not bring back a reserved name after a concurrent rename", async () => {
		const key = "PLOY_COMMIT";
		const [row] = await db
			.insert(tables.environmentVariable)
			.values({ projectId, key, value: "stored earlier" })
			.returning();
		const response = await requestDuring({ key: "MOVED" }, row.id, {
			key,
			value: "stale",
		});
		expect(response.status).toBe(409);
		expect(await stored(key)).toBeUndefined();
		expect(await stored("MOVED")).toMatchObject({ value: "stored earlier" });
	});

	test("writes to the expected key only, also during a rename", async () => {
		const before = await send("POST", "", { key: "FROM", value: "kept" });
		const update = { value: "stale", expectedKey: "FROM" };

		// Renamed after the API read the row.
		const during = await requestDuring({ key: "TO" }, before.id, update);
		expect(during.status).toBe(409);
		// Renamed before the request arrived.
		const renamed = await stored("TO");
		expect((await request("PATCH", `/${before.id}`, update)).status).toBe(409);

		expect(await stored("FROM")).toBeUndefined();
		expect(await stored("TO")).toEqual(renamed);
		const [row] = await db
			.select()
			.from(tables.environmentVariable)
			.where(eq(tables.environmentVariable.id, before.id));
		expect(row.value).toBe("kept");

		const written = await send("PATCH", `/${before.id}`, {
			value: "new",
			expectedKey: "TO",
		});
		expect(written).toMatchObject({ key: "TO" });
		// Clients that send no expected key keep working.
		await send("PATCH", `/${before.id}`, { value: "newer" });
	});

	test("does not uncover a variable that became secret meanwhile", async () => {
		const created = await send("POST", "", {
			key: "HIDDEN",
			value: "one",
			kind: "plaintext",
		});
		const response = await requestDuring(
			{ kind: EnvironmentVariableKind.SECRET },
			created.id,
			{ kind: "plaintext" },
		);
		expect(response.status).toBe(409);
		expect((await stored("HIDDEN"))?.value).toBeUndefined();
	});

	test("stores names too long for an index entry, once", async () => {
		const key = `K${randomBytes(10_000).toString("hex").toUpperCase()}`;
		const created = await send("POST", "", { key, value: "one" });
		expect(created.version).toEqual(expect.any(String));
		expect((await request("POST", "", { key, value: "two" })).status).toBe(409);
		const other = await send("POST", "", { key: "SHORT", value: "one" });
		expect((await request("PATCH", `/${other.id}`, { key })).status).toBe(409);
	});

	test("refuses names Ploy sets and gives existing ones no version", async () => {
		const key = "PLOY_CONFIG_VERSIONS";
		expect((await request("POST", "", { key, value: "{}" })).status).toBe(400);
		const other = await send("POST", "", { key: "ALLOWED", value: "one" });
		expect((await request("PATCH", `/${other.id}`, { key })).status).toBe(400);

		const [row] = await db
			.insert(tables.environmentVariable)
			.values({ projectId, key, value: "stored earlier" })
			.returning();
		expect(await stored(key)).toMatchObject({ version: null });
		const changed = await send("PATCH", `/${row.id}`, { key, value: "{}" });
		expect(changed.version).toBeNull();
	});
});

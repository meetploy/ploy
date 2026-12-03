import { OpenAPIHono } from "@hono/zod-openapi";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
	vi,
} from "vitest";

import { db, inArray, OrganizationRole, tables } from "@meetploy/db";

import dbRoutes from "./db.js";

import type * as DbServiceClient from "@/lib/db-service-client.js";
import type { ServerTypes } from "@/vars.js";

const mocks = vi.hoisted(() => ({
	postToDbService: vi.fn(),
}));

vi.mock("@/lib/db-service-client.js", async (importOriginal) => ({
	...(await importOriginal<typeof DbServiceClient>()),
	postToDbService: mocks.postToDbService,
}));

const testApp = new OpenAPIHono<ServerTypes>();

testApp.use("/*", async (c, next) => {
	const userId = c.req.header("x-test-user-id");
	if (!userId) {
		throw new Error("Missing test user id");
	}
	c.set("user", {
		id: userId,
		name: "Database query test user",
		email: `${userId}@example.com`,
		emailVerified: true,
		createdAt: new Date(),
		updatedAt: new Date(),
		image: null,
	});
	c.set("session", null);
	await next();
});
testApp.route("/orgs", dbRoutes);
testApp.route("/projects", dbRoutes);

const READ_RESULT = {
	results: [{ id: 1 }],
	success: true,
	meta: { duration: 1, rows_read: 1, rows_written: 0 },
};
const WRITE_RESULT = {
	results: [],
	success: true,
	meta: { duration: 1, rows_read: 0, rows_written: 1 },
};

// What the DB service answers when a read-only connection refuses a write.
function refusedWrite(): Response {
	return Response.json(
		{
			results: [],
			success: false,
			meta: { duration: 0, rows_read: 0, rows_written: 0 },
			error: "This statement would change the database.",
			errorCode: "read_only",
		},
		{ status: 403 },
	);
}

const WRITES = [
	"INSERT INTO items (value) VALUES ('x')",
	"UPDATE items SET value = 'x'",
	"DELETE FROM items",
	"DROP TABLE items",
	"WITH x AS (SELECT 1) DELETE FROM items",
];

describe("SQL query routes enforce organization roles", () => {
	const key = crypto.randomUUID();
	const userIds: string[] = [];
	let ownerId: string;
	let adminId: string;
	let developerId: string;
	let viewerId: string;
	let outsiderId: string;
	let organizationId: string;
	let projectId: string;
	let databaseId: string;

	function queryOrg(userId: string, body: Record<string, unknown>) {
		return testApp.request(
			`/orgs/org/${organizationId}/db/${databaseId}/query`,
			{
				method: "POST",
				headers: {
					"x-test-user-id": userId,
					"Content-Type": "application/json",
				},
				body: JSON.stringify(body),
			},
		);
	}

	function queryProject(userId: string, body: Record<string, unknown>) {
		return testApp.request(`/projects/${projectId}/db/DB/query`, {
			method: "POST",
			headers: { "x-test-user-id": userId, "Content-Type": "application/json" },
			body: JSON.stringify(body),
		});
	}

	function lastPayload(): {
		readOnly?: boolean;
		method: string;
		query: string;
	} {
		const call = mocks.postToDbService.mock.calls.at(-1);
		if (!call) {
			throw new Error("The DB service was not called");
		}
		return call[0] as { readOnly?: boolean; method: string; query: string };
	}

	// A DB service whose read-only connections refuse every write, the way the
	// read-only SQLite connection and libSQL token do.
	function dbServiceRefusing(writes: string[]) {
		mocks.postToDbService.mockImplementation(
			async (payload: { readOnly?: boolean; query: string }) => {
				const isWrite = writes.some((write) => payload.query.includes(write));
				if (isWrite && payload.readOnly !== false) {
					return refusedWrite();
				}
				return Response.json(isWrite ? WRITE_RESULT : READ_RESULT);
			},
		);
	}

	beforeAll(async () => {
		const users = await db
			.insert(tables.user)
			.values(
				["owner", "admin", "developer", "viewer", "outsider"].map((role) => ({
					email: `db-query-${role}-${key}@example.com`,
				})),
			)
			.returning();
		[ownerId, adminId, developerId, viewerId, outsiderId] = users.map(
			(user) => user.id,
		);
		userIds.push(...users.map((user) => user.id));

		const [org] = await db
			.insert(tables.organization)
			.values({ name: `DB query ${key}` })
			.returning();
		organizationId = org.id;
		await db.insert(tables.userOrganization).values([
			{ userId: ownerId, organizationId, role: OrganizationRole.OWNER },
			{ userId: adminId, organizationId, role: OrganizationRole.ADMIN },
			{ userId: developerId, organizationId, role: OrganizationRole.DEVELOPER },
			{ userId: viewerId, organizationId, role: OrganizationRole.VIEWER },
		]);

		const [database] = await db
			.insert(tables.database)
			.values({ name: `db_query_${key}`, organizationId })
			.returning();
		databaseId = database.id;

		const [project] = await db
			.insert(tables.project)
			.values({
				name: `DB query ${key}`,
				organizationId,
				deploymentUrl: `db-query-${key}`,
			})
			.returning();
		projectId = project.id;
		await db.insert(tables.projectDatabaseBinding).values({
			projectId,
			databaseId,
			bindingName: "DB",
		});
	});

	beforeEach(() => {
		mocks.postToDbService.mockReset();
		dbServiceRefusing(WRITES);
	});

	afterAll(async () => {
		await db
			.delete(tables.organization)
			.where(inArray(tables.organization.id, [organizationId]));
		await db.delete(tables.user).where(inArray(tables.user.id, userIds));
	});

	test("a viewer can still run SELECT, on a read-only connection", async () => {
		const response = await queryOrg(viewerId, {
			query: "SELECT * FROM items",
		});

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual(READ_RESULT);
		expect(lastPayload()).toMatchObject({
			databaseId,
			method: "prepare",
			query: "SELECT * FROM items",
			readOnly: true,
		});
	});

	test.each(WRITES)("a viewer gets 403 on %j", async (query) => {
		const response = await queryOrg(viewerId, { query });

		expect(response.status).toBe(403);
		expect(await response.json()).toEqual({
			message: expect.stringContaining(
				"Only organization owners and admins can run statements that change data or schema",
			),
		});
		expect(lastPayload().readOnly).toBe(true);
	});

	test("a batch that hides a write is rejected for a viewer", async () => {
		const response = await queryOrg(viewerId, {
			query: "SELECT * FROM items; DELETE FROM items",
			multiple: true,
		});

		expect(response.status).toBe(403);
		expect(lastPayload()).toMatchObject({ method: "multi", readOnly: true });
	});

	test("developers are read-only too", async () => {
		const response = await queryOrg(developerId, {
			query: "DELETE FROM items",
		});

		expect(response.status).toBe(403);
		expect(lastPayload().readOnly).toBe(true);
	});

	test.each([
		["owner", () => ownerId],
		["admin", () => adminId],
	])("an %s can write", async (_role, userId) => {
		const response = await queryOrg(userId(), { query: "DELETE FROM items" });

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual(WRITE_RESULT);
		expect(lastPayload().readOnly).toBe(false);
	});

	test("a non-member is refused before reaching the database", async () => {
		const response = await queryOrg(outsiderId, {
			query: "SELECT * FROM items",
		});

		expect(response.status).toBe(403);
		expect(mocks.postToDbService).not.toHaveBeenCalled();
	});

	describe("project binding route", () => {
		test("a viewer can SELECT", async () => {
			const response = await queryProject(viewerId, {
				query: "SELECT * FROM items",
			});

			expect(response.status).toBe(200);
			expect(lastPayload()).toMatchObject({ databaseId, readOnly: true });
		});

		test("a viewer gets 403 on a write", async () => {
			const response = await queryProject(viewerId, {
				query: "DROP TABLE items",
			});

			expect(response.status).toBe(403);
			expect(lastPayload().readOnly).toBe(true);
		});

		test("a batch that hides a write is rejected for a viewer", async () => {
			const response = await queryProject(viewerId, {
				query: "SELECT 1; UPDATE items SET value = 'x'",
				multiple: true,
			});

			expect(response.status).toBe(403);
			expect(lastPayload()).toMatchObject({ method: "multi", readOnly: true });
		});

		test.each([
			["owner", () => ownerId],
			["admin", () => adminId],
		])("an %s can write", async (_role, userId) => {
			const response = await queryProject(userId(), {
				query: "INSERT INTO items (value) VALUES ('x')",
			});

			expect(response.status).toBe(200);
			expect(lastPayload().readOnly).toBe(false);
		});
	});
});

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

import {
	db,
	inArray,
	OrganizationRole,
	ProjectStatus,
	tables,
} from "@meetploy/db";

import dbRoutes from "./db.js";

import type * as DbServiceClient from "@/lib/db-service-client.js";
import type { ServerTypes } from "@/vars.js";

const mocks = vi.hoisted(() => ({
	deleteDatabaseStorage: vi.fn(),
}));

vi.mock("@/lib/db-service-client.js", async (importOriginal) => ({
	...(await importOriginal<typeof DbServiceClient>()),
	deleteDatabaseStorage: mocks.deleteDatabaseStorage,
}));

const testApp = new OpenAPIHono<ServerTypes>();

testApp.use("/*", async (c, next) => {
	const userId = c.req.header("x-test-user-id");
	if (!userId) {
		throw new Error("Missing test user id");
	}
	c.set("user", {
		id: userId,
		name: "Database delete test user",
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

describe("DELETE /orgs/org/{orgId}/db/{databaseId}", () => {
	const key = crypto.randomUUID();
	let ownerId: string;
	let adminId: string;
	let developerId: string;
	let organizationId: string;
	let otherOrganizationId: string;
	let activeProjectId: string;
	let deletedProjectId: string;
	const userIds: string[] = [];

	const remove = (userId: string, databaseId: string, body: unknown) =>
		testApp.request(`/orgs/org/${organizationId}/db/${databaseId}`, {
			method: "DELETE",
			headers: { "x-test-user-id": userId, "Content-Type": "application/json" },
			body: JSON.stringify(body),
		});

	async function createDatabase(name: string, orgId = organizationId) {
		const [database] = await db
			.insert(tables.database)
			.values({ name: `${name}_${key}`, organizationId: orgId })
			.returning();
		return database;
	}

	async function databaseExists(databaseId: string) {
		const database = await db.query.database.findFirst({
			where: { id: databaseId },
		});
		return database !== undefined;
	}

	beforeAll(async () => {
		const users = await db
			.insert(tables.user)
			.values([
				{ email: `db-delete-owner-${key}@example.com` },
				{ email: `db-delete-admin-${key}@example.com` },
				{ email: `db-delete-dev-${key}@example.com` },
			])
			.returning();
		[ownerId, adminId, developerId] = users.map((user) => user.id);
		userIds.push(...users.map((user) => user.id));

		const [org, other] = await db
			.insert(tables.organization)
			.values([
				{ name: `DB delete ${key}` },
				{ name: `DB delete other ${key}` },
			])
			.returning();
		organizationId = org.id;
		otherOrganizationId = other.id;
		await db.insert(tables.userOrganization).values([
			{ userId: ownerId, organizationId, role: OrganizationRole.OWNER },
			{ userId: adminId, organizationId, role: OrganizationRole.ADMIN },
			{ userId: developerId, organizationId, role: OrganizationRole.DEVELOPER },
		]);

		const [active, deleted] = await db
			.insert(tables.project)
			.values([
				{
					name: `Active ${key}`,
					organizationId,
					deploymentUrl: `db-delete-active-${key}`,
				},
				{
					name: `Deleted ${key}`,
					organizationId,
					deploymentUrl: `db-delete-deleted-${key}`,
					status: ProjectStatus.DELETED,
				},
			])
			.returning();
		activeProjectId = active.id;
		deletedProjectId = deleted.id;
	});

	beforeEach(() => {
		mocks.deleteDatabaseStorage.mockReset();
		mocks.deleteDatabaseStorage.mockResolvedValue(undefined);
	});

	afterAll(async () => {
		await db
			.delete(tables.organization)
			.where(
				inArray(tables.organization.id, [organizationId, otherOrganizationId]),
			);
		await db.delete(tables.user).where(inArray(tables.user.id, userIds));
	});

	test("lets an admin drop the storage and the row", async () => {
		const database = await createDatabase("unbound");

		const response = await remove(adminId, database.id, { confirm: "DELETE" });

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			message: "Database deleted",
			id: database.id,
			name: database.name,
		});
		expect(mocks.deleteDatabaseStorage).toHaveBeenCalledWith(database.id, {
			timeout: 60_000,
		});
		expect(await databaseExists(database.id)).toBe(false);
	});

	test("refuses developers", async () => {
		const database = await createDatabase("developer");

		const response = await remove(developerId, database.id, {
			confirm: "DELETE",
		});

		expect(response.status).toBe(403);
		expect(mocks.deleteDatabaseStorage).not.toHaveBeenCalled();
		expect(await databaseExists(database.id)).toBe(true);
	});

	test("hides databases of other organizations", async () => {
		const database = await createDatabase("foreign", otherOrganizationId);

		const response = await remove(ownerId, database.id, { confirm: "DELETE" });

		expect(response.status).toBe(404);
		expect(mocks.deleteDatabaseStorage).not.toHaveBeenCalled();
		expect(await databaseExists(database.id)).toBe(true);
	});

	test("requires the DELETE confirmation", async () => {
		const database = await createDatabase("unconfirmed");

		const response = await remove(ownerId, database.id, {});

		expect(response.status).toBe(400);
		expect(mocks.deleteDatabaseStorage).not.toHaveBeenCalled();
		expect(await databaseExists(database.id)).toBe(true);
	});

	test("refuses a database bound to an active project", async () => {
		const database = await createDatabase("bound");
		await db.insert(tables.projectDatabaseBinding).values({
			projectId: activeProjectId,
			databaseId: database.id,
			bindingName: "DB",
		});

		const response = await remove(ownerId, database.id, { confirm: "DELETE" });

		expect(response.status).toBe(409);
		expect(await response.text()).toContain(
			`Active ${key} (${activeProjectId}) as db binding DB`,
		);
		expect(mocks.deleteDatabaseStorage).not.toHaveBeenCalled();
		expect(await databaseExists(database.id)).toBe(true);
	});

	test("refuses an auth database of an active project", async () => {
		const database = await createDatabase("auth");
		await db.insert(tables.projectAuthBinding).values({
			projectId: activeProjectId,
			databaseId: database.id,
			bindingName: "AUTH_DB",
			jwtSecret: "secret",
		});

		const response = await remove(ownerId, database.id, { confirm: "DELETE" });

		expect(response.status).toBe(409);
		expect(await response.text()).toContain("as auth binding AUTH_DB");
		expect(mocks.deleteDatabaseStorage).not.toHaveBeenCalled();
		expect(await databaseExists(database.id)).toBe(true);
	});

	test("deletes a database only a deleted project still binds", async () => {
		const database = await createDatabase("orphaned");
		await db.insert(tables.projectDatabaseBinding).values({
			projectId: deletedProjectId,
			databaseId: database.id,
			bindingName: "DB",
		});

		const response = await remove(ownerId, database.id, { confirm: "DELETE" });

		expect(response.status).toBe(200);
		expect(await databaseExists(database.id)).toBe(false);
		const bindings = await db.query.projectDatabaseBinding.findMany({
			where: { databaseId: database.id },
		});
		expect(bindings).toEqual([]);
	});

	test("marks the row as deleting before dropping the storage", async () => {
		const database = await createDatabase("visible");
		let rowDuringDrop: { deletingAt: Date | null } | undefined;
		mocks.deleteDatabaseStorage.mockImplementation(async () => {
			// The DB service reads the row on its own connection, and placement
			// resolution refuses it once deletingAt is committed.
			rowDuringDrop = await db.query.database.findFirst({
				where: { id: database.id },
				columns: { deletingAt: true },
			});
		});

		const response = await remove(ownerId, database.id, { confirm: "DELETE" });

		expect(response.status).toBe(200);
		expect(rowDuringDrop?.deletingAt).toBeInstanceOf(Date);
		expect(await databaseExists(database.id)).toBe(false);
	});

	test("keeps the marked row when dropping the storage fails, then retries", async () => {
		const database = await createDatabase("storage_failure");
		await db.insert(tables.projectDatabaseBinding).values({
			projectId: deletedProjectId,
			databaseId: database.id,
			bindingName: "DB",
		});
		mocks.deleteDatabaseStorage.mockRejectedValueOnce(new Error("Turso down"));

		const failed = await remove(ownerId, database.id, { confirm: "DELETE" });

		expect(failed.status).toBe(502);
		expect(await failed.text()).toContain("retry the delete");
		const row = await db.query.database.findFirst({
			where: { id: database.id },
			columns: { deletingAt: true },
		});
		expect(row?.deletingAt).toBeInstanceOf(Date);
		const bindings = await db.query.projectDatabaseBinding.findMany({
			where: { databaseId: database.id },
		});
		expect(bindings).toHaveLength(1);

		const retried = await remove(ownerId, database.id, { confirm: "DELETE" });

		expect(retried.status).toBe(200);
		expect(mocks.deleteDatabaseStorage).toHaveBeenCalledTimes(2);
		expect(await databaseExists(database.id)).toBe(false);
	});
});

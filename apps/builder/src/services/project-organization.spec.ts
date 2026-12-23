import { randomUUID } from "node:crypto";

import { afterAll, beforeEach, expect, test, vi } from "vitest";

import { db, eq, sql, tables } from "@meetploy/db";

import { syncAuthBinding } from "./auth-provisioning.js";
import { syncBindings } from "./deployment-processor.js";

const organizationIds = [randomUUID(), randomUUID()];
const [organizationId, otherOrganizationId] = organizationIds;
const databaseIds = [randomUUID(), randomUUID()];
let project: { id: string; organizationId: string };

beforeEach(async () => {
	project = { id: randomUUID(), organizationId };
	await db
		.insert(tables.organization)
		.values(organizationIds.map((id) => ({ id, name: "Bindings" })))
		.onConflictDoNothing();
	await db
		.insert(tables.database)
		.values(
			databaseIds.map((id) => ({
				id,
				name: id,
				organizationId,
				tursoCloudId: id,
			})),
		)
		.onConflictDoNothing();
	await db
		.insert(tables.project)
		.values({ ...project, name: "Bindings", deploymentUrl: project.id });
});

afterAll(async () => {
	for (const id of organizationIds) {
		await db.delete(tables.organization).where(eq(tables.organization.id, id));
	}
});

const databaseBindings = async () =>
	await db.query.projectDatabaseBinding.findMany({
		where: { projectId: { eq: project.id } },
	});

const boundDatabases = async () =>
	(await databaseBindings()).map((binding) => binding.databaseId);

async function bindDatabase(databaseId: string) {
	await syncBindings(
		"deployment",
		project,
		"database binding",
		await databaseBindings(),
		[{ bindingName: "DB", targetId: databaseId }],
		(binding) =>
			(binding as typeof tables.projectDatabaseBinding.$inferSelect).databaseId,
		async (tx, bindingName, targetId) => {
			await tx
				.insert(tables.projectDatabaseBinding)
				.values({ projectId: project.id, databaseId: targetId, bindingName });
		},
		async (tx, bindingId, _bindingName, targetId) => {
			await tx
				.update(tables.projectDatabaseBinding)
				.set({ databaseId: targetId })
				.where(eq(tables.projectDatabaseBinding.id, bindingId));
		},
		() => Promise.resolve(),
	);
}

const bindAuth = async () => {
	await syncAuthBinding({
		isProduction: true,
		project,
		auth: { binding: "AUTH_DB" },
		databaseId: databaseIds[0],
		schemaReady: true,
	});
};

const move = async () => {
	await db
		.update(tables.project)
		.set({ organizationId: otherOrganizationId })
		.where(eq(tables.project.id, project.id));
};

test("writes bindings while the project stays in its organization", async () => {
	await bindDatabase(databaseIds[0]);
	expect(await boundDatabases()).toEqual([databaseIds[0]]);

	await bindDatabase(databaseIds[1]);
	expect(await boundDatabases()).toEqual([databaseIds[1]]);
});

test("writes no binding once the project was moved", async () => {
	const moved = "moved to another organization during this deployment";
	await move();

	await expect(bindDatabase(databaseIds[0])).rejects.toThrow(moved);
	await expect(bindAuth()).rejects.toThrow(moved);

	expect(await boundDatabases()).toEqual([]);
	expect(
		await db.query.projectAuthBinding.findFirst({
			where: { projectId: { eq: project.id } },
		}),
	).toBeUndefined();
});

test("waits for a move in progress before it writes a binding", async () => {
	let binding: Promise<unknown> | undefined;

	await db.transaction(async (tx) => {
		await tx
			.update(tables.project)
			.set({ organizationId: otherOrganizationId })
			.where(eq(tables.project.id, project.id));
		binding = bindDatabase(databaseIds[0]).catch((error: unknown) => error);
		await vi.waitFor(async () => {
			const { rows } = await db.execute(
				sql`select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and query like '%"project"%'`,
			);
			expect(rows.length).toBeGreaterThan(0);
		});
	});

	expect(await binding).toBeInstanceOf(Error);
	expect(await boundDatabases()).toEqual([]);
});

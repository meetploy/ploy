import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";

import { db, eq, tables } from "@meetploy/db";

import { prepareAuthDatabase, syncAuthBinding } from "./auth-provisioning.js";

const organizationId = randomUUID();
const projectIds = [randomUUID(), randomUUID()];
let initialized = false;

beforeAll(async () => {
	const host = new URL(process.env.DATABASE_URL ?? "").hostname;
	if (!["localhost", "127.0.0.1"].includes(host)) {
		throw new Error(
			"Auth tests require an explicitly configured isolated local database",
		);
	}
	vi.stubEnv("DB_STORAGE_MODE", "basic");
	await db
		.insert(tables.organization)
		.values({ id: organizationId, name: "Auth provisioning regression" });
	initialized = true;
	await db.insert(tables.project).values(
		projectIds.map((id) => ({
			id,
			organizationId,
			name: "Auth regression",
			deploymentUrl: id,
		})),
	);
});
afterAll(async () => {
	if (initialized) {
		await db
			.delete(tables.organization)
			.where(eq(tables.organization.id, organizationId));
	}
	vi.unstubAllEnvs();
});

async function binding(projectId: string) {
	return await db.query.projectAuthBinding.findFirst({
		where: { projectId: { eq: projectId } },
	});
}

describe("auth binding publication", () => {
	test("isolates projects, recovers interrupted allocation and preserves dashboard settings on redeploy", async () => {
		const [first, second] = await Promise.all(
			projectIds.map((id) =>
				prepareAuthDatabase(organizationId, id, "AUTH_DB"),
			),
		);
		expect(first).not.toBe(second);
		expect(
			await prepareAuthDatabase(organizationId, projectIds[0], "AUTH_DB"),
		).toBe(first);
		await syncAuthBinding({
			isProduction: true,
			project: { id: projectIds[0], organizationId },
			auth: { binding: "AUTH_DB" },
			databaseId: first,
			schemaReady: false,
		});
		const initial = (await binding(projectIds[0]))!;
		expect(initial).toMatchObject({
			allowSignups: false,
			schemaReady: false,
			databaseId: first,
			// New projects refuse plus addresses and disposable domains.
			allowPlusAddresses: false,
			blockDisposableEmails: true,
		});
		await db
			.update(tables.projectAuthBinding)
			.set({ allowSignups: true, sessionExpiry: 12345 })
			.where(eq(tables.projectAuthBinding.id, initial.id));
		await syncAuthBinding({
			isProduction: true,
			project: { id: projectIds[0], organizationId },
			auth: { binding: "RENAMED", allow_signups: false },
			databaseId: first,
			schemaReady: false,
		});
		expect(await binding(projectIds[0])).toMatchObject({
			id: initial.id,
			jwtSecret: initial.jwtSecret,
			bindingName: "RENAMED",
			allowSignups: true,
			sessionExpiry: 12345,
			schemaReady: false,
		});
		expect(
			await prepareAuthDatabase(organizationId, projectIds[0], "RENAMED"),
		).toBe(first);
		await syncAuthBinding({
			isProduction: true,
			project: { id: projectIds[0], organizationId },
			auth: { binding: "RENAMED" },
			databaseId: first,
			schemaReady: true,
		});
		await syncAuthBinding({
			isProduction: true,
			project: { id: projectIds[0], organizationId },
			auth: { binding: "RENAMED" },
			databaseId: first,
			schemaReady: false,
		});
		expect(await binding(projectIds[0])).toMatchObject({
			schemaReady: true,
			allowSignups: true,
		});
		await syncAuthBinding({
			isProduction: true,
			project: { id: projectIds[1], organizationId },
			auth: { binding: "AUTH_DB", allow_signups: true },
			databaseId: second,
			schemaReady: true,
		});
		expect(await binding(projectIds[1])).toMatchObject({
			databaseId: second,
			allowSignups: true,
			schemaReady: true,
		});
	});

	test("previews cannot create, replace, delete, or rename production auth bindings", async () => {
		const before = await Promise.all(projectIds.map(binding));
		await expect(
			syncAuthBinding({
				isProduction: false,
				project: { id: projectIds[0], organizationId },
				auth: { binding: "PREVIEW", allow_signups: true },
				databaseId: "wrong",
				schemaReady: true,
			}),
		).resolves.toBeUndefined();
		await expect(
			syncAuthBinding({
				isProduction: false,
				project: { id: projectIds[0], organizationId },
				schemaReady: false,
			}),
		).resolves.toBeUndefined();
		await expect(
			syncAuthBinding({
				isProduction: false,
				project: { id: projectIds[1], organizationId },
				auth: { binding: "NEW" },
				schemaReady: true,
			}),
		).resolves.toBeUndefined();
		expect(await Promise.all(projectIds.map(binding))).toEqual(before);
	});
});

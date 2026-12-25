import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { and, db, eq, tables } from "@meetploy/db";

import { runSignInRecordCleanup } from "./sign-in-record-cleanup.js";

import type * as ToolsAuth from "@meetploy/tools/auth";

const { cleanup } = vi.hoisted(() => ({
	cleanup:
		vi.fn<
			(store: unknown, projectId: string, from: Date | null) => Promise<boolean>
		>(),
}));

vi.mock("@meetploy/tools/auth", async (importOriginal) => ({
	...(await importOriginal<typeof ToolsAuth>()),
	cleanupSignInRecords: cleanup,
}));

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const { authSignInRecordStore: stores, projectAuthBinding: bindings } = tables;

describe("sign-in record cleanup", () => {
	const now = new Date();
	let organizationId: string;
	let projectId: string;
	let databaseId: string;

	async function nextCleanup() {
		const rows = await db
			.select()
			.from(stores)
			.where(
				and(eq(stores.projectId, projectId), eq(stores.databaseId, databaseId)),
			);
		return rows.at(0)?.nextCleanupAt;
	}
	const ownCalls = () =>
		cleanup.mock.calls.filter(([, project]) => project === projectId);

	async function bindAuth(signInRecordsSince: Date | null) {
		await db.insert(bindings).values({
			projectId,
			databaseId,
			bindingName: "AUTH_DB",
			jwtSecret: "secret",
			signInRecordsSince,
		});
	}

	beforeEach(async () => {
		cleanup.mockReset().mockResolvedValue(true);
		const key = crypto.randomUUID();
		const [organization] = await db
			.insert(tables.organization)
			.values({ name: `Records ${key}` })
			.returning();
		organizationId = organization.id;
		const [project] = await db
			.insert(tables.project)
			.values({ name: "Shop", organizationId, deploymentUrl: `records-${key}` })
			.returning();
		projectId = project.id;
		const [database] = await db
			.insert(tables.database)
			.values({ name: `records_${key}`, organizationId, region: "us-central1" })
			.returning();
		databaseId = database.id;
		await db.insert(stores).values({
			projectId,
			databaseId,
			nextCleanupAt: new Date(now.getTime() - 1),
		});
	});

	afterEach(async () => {
		await db
			.delete(tables.organization)
			.where(eq(tables.organization.id, organizationId));
	});

	it("deletes records older than 90 days and comes back later", async () => {
		await bindAuth(new Date(now.getTime() - 200 * DAY_MS));
		await runSignInRecordCleanup(now);
		expect(ownCalls()).toHaveLength(1);
		expect(ownCalls()[0][2]).toEqual(new Date(now.getTime() - 90 * DAY_MS));
		expect(await nextCleanup()).toEqual(new Date(now.getTime() + 6 * HOUR_MS));

		await runSignInRecordCleanup(now);
		expect(ownCalls()).toHaveLength(1);
	});

	it.each([
		["turned records off", true],
		["dropped auth", false],
	])("deletes everything once a project %s", async (_name, bound) => {
		if (bound) {
			await bindAuth(null);
		}
		await runSignInRecordCleanup(now);
		expect(ownCalls()).toEqual([[expect.anything(), projectId, null]]);
		expect(await nextCleanup()).toBeUndefined();
	});

	it("continues a large cleanup and retries a failed one", async () => {
		cleanup.mockResolvedValue(false);
		await runSignInRecordCleanup(now);
		expect(await nextCleanup()).toEqual(now);

		cleanup.mockRejectedValue(new Error("database asleep"));
		await runSignInRecordCleanup(now);
		expect(await nextCleanup()).toEqual(new Date(now.getTime() + HOUR_MS / 4));
	});

	it("claims a store once when replicas run together", async () => {
		await bindAuth(now);
		await Promise.all([
			runSignInRecordCleanup(now),
			runSignInRecordCleanup(now),
		]);
		expect(ownCalls()).toHaveLength(1);
	});
});

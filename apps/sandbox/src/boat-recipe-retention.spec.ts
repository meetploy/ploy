import { randomUUID } from "node:crypto";

import { ResponseError } from "@boatdev/sdk";
import {
	afterAll,
	afterEach,
	beforeEach,
	describe,
	expect,
	test,
	vi,
} from "vitest";

import {
	closeDatabase,
	db,
	eq,
	OrganizationStatus,
	ProjectStatus,
	sql,
	tables,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";

import { settleDeletedProjectRecipes } from "./boat-recipe-retention.js";
import { createBoatRecipeRoutes } from "./boat-recipe-routes.js";
import { BOAT_RECIPE_MAX_MS, sha256 } from "./boat-recipe.js";

import type { BoatRecipeState } from "./boat-recipe.js";
import type { BoatApi } from "@boatdev/sdk";

// The sweep works on the operations of every deleted project it finds.
const database = await vi.hoisted(async () => {
	const { createThrowawayDatabase } = await import(
		"@meetploy/db/testing/throwaway-database"
	);
	return await createThrowawayDatabase();
});

const operations = tables.sandboxRecipeOperation;

function notFound() {
	return new ResponseError(new Response(null, { status: 404 }), "not found");
}

/** Boat as the recipes see it: machines by idempotency key and named snapshots. */
function fakeBoat() {
	const machines = new Set<string>();
	const created = new Map<string, string>();
	const snapshots = new Map<string, string>();
	const deletions = new Map<string, string>();
	const behaviour = {
		loseCreateAnswer: false,
		pendingDeletions: false,
		down: false,
	};
	const answer = async <T>(respond: () => T): Promise<T> => {
		if (behaviour.down) {
			throw new Error("provider unavailable");
		}
		return respond();
	};
	const api = {
		create: vi.fn(
			async ({ idempotencyKey }: { idempotencyKey: string }) =>
				await answer(() => {
					let id = created.get(idempotencyKey);
					if (!id) {
						id = `bx_${created.size + 1}`;
						created.set(idempotencyKey, id);
						machines.add(id);
					}
					if (behaviour.loseCreateAnswer) {
						behaviour.loseCreateAnswer = false;
						throw new Error("connection reset");
					}
					return { sandbox: { id } };
				}),
		),
		deleteSandbox: vi.fn(
			async ({ sandboxId }: { sandboxId: string }) =>
				await answer(() => {
					if (!machines.has(sandboxId)) {
						throw notFound();
					}
					if (behaviour.pendingDeletions) {
						deletions.set(`delete-${sandboxId}`, sandboxId);
						return {
							operation: { id: `delete-${sandboxId}`, status: "pending" },
						};
					}
					machines.delete(sandboxId);
					return {
						operation: { id: `delete-${sandboxId}`, status: "completed" },
					};
				}),
		),
		getDeletionOperation: vi.fn(
			async ({ operationId }: { operationId: string }) =>
				await answer(() => {
					machines.delete(deletions.get(operationId) ?? "");
					return { operation: { id: operationId, status: "completed" } };
				}),
		),
		getNamedSnapshot: vi.fn(
			async ({ name }: { name: string }) =>
				await answer(() => {
					const snapshotId = snapshots.get(name);
					if (!snapshotId) {
						throw notFound();
					}
					return { snapshot: { snapshotId, status: "ready" } };
				}),
		),
	};
	return {
		api: api as unknown as BoatApi,
		calls: api,
		machines,
		snapshots,
		behaviour,
	};
}

describe("recipe operations of deleted projects", () => {
	let organizationId: string;
	let projectId: string;
	let boat: ReturnType<typeof fakeBoat>;
	const warn = vi.spyOn(logger, "warn");

	beforeEach(async () => {
		vi.stubEnv("SANDBOX_AUTH_TOKEN", "platform-fixture-token");
		vi.stubEnv("SANDBOX_PROVIDER", "boat");
		vi.stubEnv("BOAT_ORG", "");
		warn.mockClear();
		boat = fakeBoat();
		organizationId = randomUUID();
		projectId = randomUUID();
		await db
			.insert(tables.organization)
			.values({ id: organizationId, name: "Recipe retention" });
		await db.insert(tables.project).values({
			id: projectId,
			organizationId,
			name: "Recipe retention",
			deploymentUrl: projectId,
		});
	});

	afterEach(async () => {
		vi.unstubAllEnvs();
		await db.execute(
			sql`TRUNCATE ${tables.organization}, ${tables.sandboxRecipeLeftover} CASCADE`,
		);
	});

	afterAll(async () => {
		await closeDatabase();
		await database.drop();
	});

	async function request(path: string, body: Record<string, unknown> = {}) {
		return await createBoatRecipeRoutes({ api: boat.api }).request(path, {
			method: "POST",
			headers: {
				Authorization: "Bearer platform-fixture-token",
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				organizationId,
				projectId,
				confirmation: projectId,
				...body,
			}),
		});
	}

	const prepare = async () =>
		await request("/prepare", {
			idempotencyKey: "recipe-fixture",
			sourceKind: "boat-setup",
			setupScript: "printf approved",
			sourceDigest: sha256("printf approved"),
			runtimeBundleDigest: sha256("bundle"),
			cliVersions: { fixture: "1.0.0" },
			artifacts: [
				{
					name: "runtime.mjs",
					sha256: sha256("bundle"),
					contentBase64: Buffer.from("bundle").toString("base64"),
				},
			],
		});

	async function preparedOperation() {
		const response = await prepare();
		expect(response.status).toBe(200);
		return (await db.query.sandboxRecipeOperation.findFirst({
			where: { projectId },
		}))!;
	}

	/** Moves the operation past its setup deadline. */
	async function expire(operationId: string) {
		const row = (await db.query.sandboxRecipeOperation.findFirst({
			where: { id: operationId },
		}))!;
		const acceptedAt = Date.now() - BOAT_RECIPE_MAX_MS - 60_000;
		await db
			.update(operations)
			.set({
				state: { ...row.state, acceptedAt },
				expiresAt: new Date(acceptedAt + BOAT_RECIPE_MAX_MS),
			})
			.where(eq(operations.id, operationId));
	}

	async function readyOperation(state: Partial<BoatRecipeState> = {}) {
		const row = await preparedOperation();
		const templateName = String(row.state.templateName);
		boat.machines.add("bx_ready");
		boat.snapshots.set(templateName, "snapshot-fixture");
		await db
			.update(operations)
			.set({
				phase: "ready",
				state: {
					...row.state,
					phase: "ready",
					sandboxId: "bx_ready",
					snapshotId: "snapshot-fixture",
					...state,
				},
			})
			.where(eq(operations.id, row.id));
		return { id: row.id, templateName };
	}

	const deleteProject = async () =>
		await db
			.update(tables.project)
			.set({ status: ProjectStatus.DELETED })
			.where(eq(tables.project.id, projectId));
	/** What the builder does last; the foreign key refuses it before. */
	const removeProjectRow = async () =>
		await db.delete(tables.project).where(eq(tables.project.id, projectId));
	const leftovers = async () => await db.query.sandboxRecipeLeftover.findMany();
	const remaining = async () => await db.$count(operations);

	test("deletes a running builder and keeps a record of the approved snapshot", async () => {
		const { id, templateName } = await readyOperation();
		await deleteProject();

		expect(await settleDeletedProjectRecipes(boat.api)).toBe(1);

		expect(boat.machines.size).toBe(0);
		await removeProjectRow();
		expect(boat.snapshots.has(templateName)).toBe(true);
		expect(await leftovers()).toEqual([
			expect.objectContaining({
				operationId: id,
				organizationId,
				projectId,
				providerOrg: "personal",
				templateName,
				templateSnapshotId: "snapshot-fixture",
				templateStatus: "kept",
				builderStatus: "none",
			}),
		]);
	});

	test("records nothing when neither machine nor snapshot is left", async () => {
		const { templateName } = await readyOperation({ machineDeleted: true });
		boat.machines.clear();
		boat.snapshots.delete(templateName);
		await deleteProject();
		expect(await settleDeletedProjectRecipes(boat.api)).toBe(1);
		expect(boat.calls.deleteSandbox).not.toHaveBeenCalled();
		expect(await leftovers()).toEqual([]);
		await removeProjectRow();
	});

	test("follows a deletion the provider has not finished", async () => {
		await readyOperation();
		await deleteProject();
		boat.behaviour.pendingDeletions = true;
		expect(await settleDeletedProjectRecipes(boat.api)).toBe(0);
		expect(await remaining()).toBe(1);
		expect(await settleDeletedProjectRecipes(boat.api)).toBe(1);
		expect(boat.machines.size).toBe(0);
		expect(boat.calls.deleteSandbox).toHaveBeenCalledTimes(1);
	});

	test("finds and deletes the machine of a create whose answer was lost", async () => {
		const { id } = await preparedOperation();
		boat.behaviour.loseCreateAnswer = true;
		await request(`/${id}/advance`);
		expect(boat.machines.size).toBe(1);
		await deleteProject();

		expect(await settleDeletedProjectRecipes(boat.api)).toBe(1);
		expect(boat.machines.size).toBe(0);
		expect(await leftovers()).toEqual([]);
		await removeProjectRow();
	});

	test("records an unresolved create after the deadline instead of starting a machine", async () => {
		const { id } = await preparedOperation();
		boat.behaviour.loseCreateAnswer = true;
		await request(`/${id}/advance`);
		await expire(id);
		await deleteProject();
		boat.calls.create.mockClear();

		expect(await settleDeletedProjectRecipes(boat.api)).toBe(1);
		expect(boat.calls.create).not.toHaveBeenCalled();
		expect(await leftovers()).toEqual([
			expect.objectContaining({
				operationId: id,
				builderSandboxId: null,
				builderStatus: "unverified",
				templateStatus: "none",
			}),
		]);
	});

	test("an operation that never reached the provider leaves nothing", async () => {
		await preparedOperation();
		await deleteProject();
		expect(await settleDeletedProjectRecipes(boat.api)).toBe(1);
		expect(boat.calls.create).not.toHaveBeenCalled();
		expect(await leftovers()).toEqual([]);
	});

	test("waits for a live lease and takes over an expired one", async () => {
		const { id } = await readyOperation();
		await deleteProject();
		await db
			.update(operations)
			.set({
				leaseOwner: "worker",
				leaseUntil: new Date(Date.now() + 60_000),
			})
			.where(eq(operations.id, id));
		expect(await settleDeletedProjectRecipes(boat.api)).toBe(0);
		expect(await settleDeletedProjectRecipes(null)).toBe(0);
		expect(boat.calls.deleteSandbox).not.toHaveBeenCalled();
		expect(await remaining()).toBe(1);

		await db
			.update(operations)
			.set({ leaseUntil: new Date(Date.now() - 1_000) })
			.where(eq(operations.id, id));
		expect(await settleDeletedProjectRecipes(boat.api)).toBe(1);
		expect(boat.machines.size).toBe(0);
	});

	test("a project deleted during a step keeps its operation until the step is saved", async () => {
		const { id } = await preparedOperation();
		let answerCreate = () => {};
		const held = new Promise<void>((resolve) => {
			answerCreate = resolve;
		});
		boat.calls.create.mockImplementationOnce(async () => {
			boat.machines.add("bx_late");
			await held;
			return { sandbox: { id: "bx_late" } };
		});
		const step = request(`/${id}/advance`);
		await vi.waitFor(() => {
			expect(boat.calls.create).toHaveBeenCalled();
		});
		await deleteProject();
		expect(await settleDeletedProjectRecipes(boat.api)).toBe(0);
		answerCreate();
		expect((await step).status).toBe(200);
		expect(await settleDeletedProjectRecipes(boat.api)).toBe(1);
		expect(boat.machines.size).toBe(0);
	});

	test("two control planes settle an operation once", async () => {
		await readyOperation();
		await deleteProject();
		const settled = await Promise.all([
			settleDeletedProjectRecipes(boat.api),
			settleDeletedProjectRecipes(boat.api),
		]);
		expect(settled[0] + settled[1]).toBe(1);
		expect(boat.machines.size).toBe(0);
		expect(await leftovers()).toHaveLength(1);
	});

	test("keeps the operation while the provider is unreachable, with one warning per sweep", async () => {
		await readyOperation({ machineDeleted: true });
		await deleteProject();
		boat.behaviour.down = true;
		expect(await settleDeletedProjectRecipes(boat.api)).toBe(0);
		expect(await remaining()).toBe(1);
		expect(
			warn.mock.calls.filter(
				([message]) =>
					message === "Could not settle recipe operations of deleted projects",
			),
		).toHaveLength(1);
		boat.behaviour.down = false;
		expect(await settleDeletedProjectRecipes(boat.api)).toBe(1);
	});

	test("without the provider, deletion goes on and the resources are recorded", async () => {
		const { id, templateName } = await readyOperation();
		await deleteProject();
		expect(await settleDeletedProjectRecipes(null)).toBe(1);
		await removeProjectRow();
		expect(await leftovers()).toEqual([
			expect.objectContaining({
				operationId: id,
				templateName,
				templateStatus: "kept",
				builderSandboxId: "bx_ready",
				builderStatus: "unverified",
			}),
		]);
	});

	test("leaves the operations of live projects alone", async () => {
		await readyOperation();
		expect(await settleDeletedProjectRecipes(boat.api)).toBe(0);
		expect(await settleDeletedProjectRecipes(null)).toBe(0);
		expect(await remaining()).toBe(1);
		expect(boat.machines.size).toBe(1);
	});

	test.each(["project", "organization"])(
		"a deleted %s starts and advances no operation",
		async (deleted) => {
			const { id } = await preparedOperation();
			if (deleted === "project") {
				await deleteProject();
			} else {
				await db
					.update(tables.organization)
					.set({ status: OrganizationStatus.DELETED })
					.where(eq(tables.organization.id, organizationId));
			}
			expect((await prepare()).status).toBe(404);
			expect((await request(`/${id}/advance`)).status).toBe(404);
			expect(boat.calls.create).not.toHaveBeenCalled();
		},
	);

	test("a deletion that commits while an operation is being prepared wins", async () => {
		let preparing: Promise<Response> | undefined;
		await db.transaction(async (tx) => {
			await tx
				.update(tables.project)
				.set({ status: ProjectStatus.DELETED })
				.where(eq(tables.project.id, projectId));
			preparing = prepare();
			await vi.waitFor(async () => {
				const { rows } = await db.execute(
					sql`SELECT 1 FROM pg_locks WHERE NOT granted AND pid IN (SELECT pid FROM pg_stat_activity WHERE datname = current_database())`,
				);
				expect(rows).not.toEqual([]);
			});
		});
		expect((await preparing!).status).toBe(404);
		expect(await remaining()).toBe(0);
	});
});

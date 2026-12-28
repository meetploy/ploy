import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import {
	initialHostPgPins,
	assertInitialHostPgEnvironment,
	verifyInitialHostPgIdentity,
} from "./testing/execution-initial-host-target.fixture.js";

import type { initialHostPgFixture } from "./testing/execution-initial-host-pg.fixture.js";
import type * as Database from "@meetploy/db";

type Fixture = Awaited<ReturnType<typeof initialHostPgFixture>>;
const enabled = process.env.PLOY_INITIAL_HOST_PG === "1";
let fixture: typeof initialHostPgFixture;
let current: Fixture | undefined;
let database: typeof Database;
const savedEnv: Record<string, string | undefined> = {};

async function provision() {
	current = await fixture();
	const response = await current.send(current.provision);
	expect(response.status).toBe(200);
	expect(response.body.result).toMatchObject({ state: "controller-ready" });
	expect(
		(await current.independent()).journal.initialLifecycle?.provision,
	).toEqual({ request: current.provision, state: "committed" });
	return current;
}
function configWrites(f: Fixture) {
	return f.calls.filter(
		(call) =>
			call.method === "PUT" &&
			call.path.endsWith("/files") &&
			call.body.includes(".ploy-phantom-staging"),
	);
}
async function revoke(f: Fixture, kind: "funding" | "head" | "live") {
	if (kind === "funding") {
		f.state.denied = true;
	}
	if (kind === "head") {
		await database.pool.query(
			"UPDATE execution_allocation SET current_attempt_id=$1,cas_revision=cas_revision+1 WHERE id=$2 AND organization_id=$3",
			["PUBLIC-revoked-head", f.scope.allocationId, f.scope.organizationId],
		);
	}
	if (kind === "live") {
		await database.pool.query(
			"UPDATE execution_allocation SET status='closed' WHERE id=$1 AND organization_id=$2",
			[f.scope.allocationId, f.scope.organizationId],
		);
	}
}
function initialHostPgTests() {
	beforeAll(async () => {
		const pins = initialHostPgPins(process.env.DATABASE_URL);
		for (const [key, value] of Object.entries(pins)) {
			savedEnv[key] = process.env[key];
			process.env[key] = value;
		}
		// No DB/cache client or fixture import occurs until every effective target is pinned and verified.
		assertInitialHostPgEnvironment();
		fixture = (await import("./testing/execution-initial-host-pg.fixture.js"))
			.initialHostPgFixture;
		database = await import("@meetploy/db");
		await verifyInitialHostPgIdentity((sql) => database.pool.query(sql));
	});
	afterEach(async () => {
		await current?.cleanup();
		current = undefined;
	});
	afterAll(async () => {
		if (database) {
			await database.pool.end();
		}
		for (const [key, value] of Object.entries(savedEnv)) {
			if (value === undefined) {
				Reflect.deleteProperty(process.env, key);
			} else {
				process.env[key] = value;
			}
		}
	});
	it("rejects injected constructor arguments; commits signed provision/start intents and nonces before real SDK transport", async () => {
		const f = await provision();
		expect(() =>
			Reflect.apply(f.factory, undefined, [{ store: {} }]),
		).toThrow();
		expect(
			f.calls.filter(
				(call) => call.path === "/sandboxes" && call.method === "POST",
			),
		).toHaveLength(1);
		const start = f.request("start"),
			response = await f.send(start, true);
		expect(response.status).toBe(200);
		expect(response.body.result.state).toBe("supervisor-running");
		expect(
			(await f.independent()).journal.initialLifecycle?.start,
		).toMatchObject({ request: start, state: "started" });
		expect(configWrites(f)).toHaveLength(1);
		expect(
			f.calls
				.filter((call) => call.path.endsWith("/commands"))
				.every((call) => !call.body.includes(f.config.token)),
		).toBe(true);
		const before = await f.read(),
			count = f.calls.length;
		await f.send(start, true);
		expect(await f.read()).toEqual(before);
		expect(f.calls).toHaveLength(count);
	});
	it("first actual SDK retryable 502 secret-config dispatch is exactly one; persists taint and never resends", async () => {
		const f = await provision();
		f.state.failConfig = true;
		const start = f.request("start"),
			response = await f.send(start, true);
		expect(response.status).toBe(200);
		expect(response.body.result.state).toBe("unknown");
		expect(configWrites(f)).toHaveLength(1);
		expect(
			(await f.independent()).journal.initialLifecycle?.start,
		).toMatchObject({ request: start, state: "tainted" });
		const count = f.calls.length;
		await f.send(start, true);
		await f.send(f.request("start"), true);
		await f.send(start, true, f.factory());
		expect(configWrites(f)).toHaveLength(1);
		expect(f.calls).toHaveLength(count);
		f.state.denied = true;
		expect((await f.send(f.request("stop"))).body.result.state).toBe(
			"teardown-confirmed",
		);
		expect((await f.independent()).status).toBe("erased");
		expect(
			f.calls
				.filter((call) => call.method === "DELETE")
				.map((call) => call.path),
		).toEqual([`/sandboxes/${f.handle}`]);
	});
	it("genuine PostgreSQL allocation-lock backend termination prevents the next SDK dispatch", async () => {
		const f = await provision();
		let terminated = 0;
		f.state.afterReserve = async () => {
			const key = JSON.stringify([
				"profile-free-execution-v2",
				f.scope.organizationId,
				f.scope.projectId,
				f.scope.allocationId,
			]);
			const result = await database.pool.query<{ pid: number }>(
				`SELECT DISTINCT l.pid FROM pg_locks l WHERE l.locktype='advisory' AND l.granted AND l.classid=((hashtextextended($1,0) >> 32) & 4294967295)::oid AND l.objid=(hashtextextended($1,0) & 4294967295)::oid AND l.objsubid=1`,
				[key],
			);
			expect(result.rows).toHaveLength(1);
			const killed = await database.pool.query<{ killed: boolean }>(
				"SELECT pg_terminate_backend($1) AS killed",
				[result.rows[0].pid],
			);
			expect(killed.rows[0].killed).toBe(true);
			terminated++;
			await database.pool.query("SELECT 1");
		};
		const count = f.calls.length,
			response = await f.send(f.request("start"), true);
		expect(terminated).toBe(1);
		expect(response.body.result.state).not.toBe("supervisor-running");
		expect(
			f.calls.slice(count).filter((call) => call.path.endsWith("/commands")),
		).toHaveLength(1);
		expect(configWrites(f)).toHaveLength(0);
		expect(
			(await f.independent()).journal.initialLifecycle?.start?.request,
		).toEqual(f.request("start"));
		await f.send(f.request("start"), true);
		expect(configWrites(f)).toHaveLength(0);
	});
	it.each(["funding", "head", "live"] as const)(
		"%s revocation between reserve and config prevents the next SDK",
		async (kind) => {
			const f = await provision();
			let revoked = 0;
			f.state.afterReserve = async () => {
				await revoke(f, kind);
				revoked++;
			};
			const count = f.calls.length,
				response = await f.send(f.request("start"), true);
			expect(revoked).toBe(1);
			expect(response.body.result.state).toBe("unknown");
			expect(
				f.calls.slice(count).filter((call) => call.path.endsWith("/commands")),
			).toHaveLength(1);
			expect(configWrites(f)).toHaveLength(0);
			await f.send(f.request("start"), true);
			expect(configWrites(f)).toHaveLength(0);
		},
	);
	it.each(["funding", "head", "live"] as const)(
		"READ and STOP preserve original-resource custody after %s revocation",
		async (kind) => {
			const f = await provision();
			await revoke(f, kind);
			const sourceCount = f.state.sourceCalls,
				read = await f.send(f.request("read", true));
			expect(read.status).toBe(200);
			expect(read.body.result.state).toBe("not-started");
			const stopped = await f.send(f.request("stop", true));
			expect(stopped.status).toBe(200);
			expect(stopped.body.result).toMatchObject({
				state: "teardown-confirmed",
				erasure: { providerOperationId: f.deletionId },
			});
			expect(f.state.sourceCalls).toBe(sourceCount);
			const saved = await f.independent();
			expect(saved.status).toBe("erased");
			expect(saved.active).toBe(false);
			expect(saved.journal.initialLifecycle?.stop?.deletion).toMatchObject({
				handle: f.handle,
				operationId: f.deletionId,
				status: "completed",
			});
			await assertRevocationPreserved(f, kind);
			expect(
				f.calls
					.filter((call) => call.method === "DELETE")
					.map((call) => call.path),
			).toEqual([`/sandboxes/${f.handle}`]);
		},
	);
	it("positive exact original deletion completion persists before reporting success without generic erase fiction", async () => {
		const f = await provision(),
			response = await f.send(f.request("stop", true));
		expect(response.status).toBe(200);
		expect(response.body.result.state).toBe("teardown-confirmed");
		const saved = await f.independent();
		expect(saved.status).toBe("erased");
		expect(saved.active).toBe(false);
		expect(saved.journal.initialLifecycle?.stop).toMatchObject({
			state: "completed",
			deletion: {
				handle: f.handle,
				operationId: f.deletionId,
				status: "completed",
			},
		});
		expect(saved.journal.slots.erase).toBeUndefined();
	});
	it.each(["target", "operation", "pending"])(
		"never confirms a %s mismatch or incomplete deletion; READ resumes only original operation",
		async (mismatch) => {
			const f = await provision();
			if (mismatch === "target") {
				f.state.deletionTarget = "bx_PUBLICother";
			}
			if (mismatch === "operation") {
				f.state.deletionOperation = "PUBLIC-other-operation";
			}
			if (mismatch === "pending") {
				f.state.deletionStatus = "pending";
			}
			const stopped = await f.send(f.request("stop", true));
			expect(stopped.body.result.state).toBe("unknown");
			expect((await f.independent()).status).not.toBe("erased");
			const deletionPath = `/deletion-operations/${f.deletionId}`;
			const receiptReads = () =>
				f.calls
					.filter((call) => call.path.startsWith("/deletion-operations/"))
					.map((call) => call.path);
			// A mismatched id/target fails namespace authentication before the SDK poll.
			const readsBeforeRecovery = mismatch === "pending" ? 2 : 1;
			expect(receiptReads()).toEqual(
				Array.from({ length: readsBeforeRecovery }, () => deletionPath),
			);
			f.state.denied = true;
			f.state.deletionTarget = f.handle;
			f.state.deletionOperation = f.deletionId;
			f.state.deletionStatus = "completed";
			const read = await f.send(f.request("read", true));
			expect(read.status).toBe(200);
			expect(read.body.result.state).toBe("teardown-confirmed");
			expect(f.calls.filter((call) => call.method === "DELETE")).toHaveLength(
				1,
			);
			// Recovery authenticates the exact accepted operation, then polls that same receipt.
			expect(receiptReads()).toEqual(
				Array.from({ length: readsBeforeRecovery + 2 }, () => deletionPath),
			);
		},
	);
	it.each(["funding", "head", "live"] as const)(
		"running original supervisor remains READ/STOP-addressable after %s revocation",
		async (kind) => {
			const f = await provision();
			expect((await f.send(f.request("start"), true)).body.result.state).toBe(
				"supervisor-running",
			);
			await revoke(f, kind);
			const sourceCount = f.state.sourceCalls;
			expect((await f.send(f.request("read"))).body.result.state).toBe(
				"supervisor-running",
			);
			expect((await f.send(f.request("stop"))).body.result.state).toBe(
				"teardown-confirmed",
			);
			expect(f.state.sourceCalls).toBe(sourceCount);
			expect((await f.independent()).status).toBe("erased");
			await assertRevocationPreserved(f, kind);
			expect(
				f.calls
					.filter((call) => call.method === "DELETE")
					.map((call) => call.path),
			).toEqual([`/sandboxes/${f.handle}`]);
		},
	);
	it.each(["read", "stop"] as const)(
		"undelivered intended START retains original custody for %s without accepting a slot",
		async (action) => {
			const f = await provision(),
				request = f.request(action),
				response = await f.send(request);
			expect(response.status).toBe(200);
			expect(response.body.result.state).toBe(
				action === "read" ? "not-started" : "teardown-confirmed",
			);
			if (response.body.action !== "read" && response.body.action !== "stop") {
				throw Error("Expected signed original-resource control response");
			}
			expect(response.body.originalStartCommitment).toBeNull();
			const row = await f.independent();
			expect(row.journal.initialLifecycle?.start).toBeUndefined();
			expect(configWrites(f)).toHaveLength(0);
			if (action === "stop") {
				if (request.action !== "stop") {
					throw Error("Expected signed STOP fixture");
				}
				expect(
					row.journal.initialLifecycle?.stop?.request.originalStartCommitment,
				).toEqual(request.originalStartCommitment);
				const count = f.calls.length;
				const late = await f.send(f.request("start"), true);
				expect(late.body.result.state).toBe("unavailable");
				expect(f.calls).toHaveLength(count);
				expect(
					(await f.independent()).journal.initialLifecycle?.start,
				).toBeUndefined();
			}
		},
	);
	it("uses only the actual scoped approved recipe when BOAT_ORG is unset; preserves normal provision and original READ/STOP custody", async () => {
		current = await fixture(undefined, { approvedRecipeOperation: true });
		const f = current;
		const operation = f.approvedRecipeOperation;
		if (!operation) {
			throw Error("Expected persisted approved recipe fixture");
		}
		f.state.snapshotSourceSandboxId = operation.state.sandboxId;
		Reflect.deleteProperty(process.env, "BOAT_ORG");
		const environmentBefore = JSON.stringify(
			Object.entries(process.env).sort(([a], [b]) => a.localeCompare(b)),
		);
		f.state.beforeProvider = async () => {
			expect(process.env.BOAT_ORG).toBeUndefined();
		};
		const scope = {
			organizationId: f.scope.organizationId,
			projectId: f.scope.projectId,
		};
		const { readResourceOwnerCertification } = await import(
			"./execution-resource-owner-certification.js"
		);
		const stored = await database.db.query.sandboxRecipeOperation.findFirst({
			where: { id: operation.recipe.operationId, ...scope },
		});
		expect(stored).toMatchObject({
			...scope,
			id: operation.recipe.operationId,
			phase: "ready",
			recipeHash: operation.provenance.recipeHash,
			sourceDigest: operation.recipe.sourceDigest,
			recipe: operation.recipe,
			state: operation.state,
		});
		const updateOperation =
			"UPDATE sandbox_recipe_operation SET phase=$1 WHERE id=$2 AND organization_id=$3 AND project_id=$4";
		await database.pool.query(updateOperation, [
			"setup",
			operation.recipe.operationId,
			scope.organizationId,
			scope.projectId,
		]);
		const nativeCallsBefore = f.calls.length;
		await expect(readResourceOwnerCertification(scope)).rejects.toThrow(
			"RESOURCE_OWNER_CERTIFICATION_UNAVAILABLE",
		);
		expect(f.calls).toHaveLength(nativeCallsBefore);
		await database.pool.query(updateOperation, [
			"ready",
			operation.recipe.operationId,
			scope.organizationId,
			scope.projectId,
		]);
		const certificate = await readResourceOwnerCertification(scope);
		expect(certificate.projection.native).toMatchObject({
			organizationId: "PUBLIC-initial-host",
			templateName: operation.provenance.templateName,
			templateSnapshotId: operation.provenance.templateSnapshotId,
		});
		const issuer = await database.pool.query<{
			certified_resource_owner_scope_hash: string;
		}>(
			"SELECT certified_resource_owner_scope_hash FROM trusted_backend_issuer WHERE id=$1 AND organization_id=$2 AND project_id=$3",
			[
				f.initial.subject.allocationIssuerId,
				scope.organizationId,
				scope.projectId,
			],
		);
		expect(issuer.rows).toHaveLength(1);
		expect(certificate.scope.certifiedResourceOwnerScopeHash).toBe(
			issuer.rows[0].certified_resource_owner_scope_hash,
		);
		expect((await f.send(f.provision)).body.result.state).toBe(
			"controller-ready",
		);
		expect((await f.send(f.request("read", true))).body.result.state).toBe(
			"not-started",
		);
		expect((await f.send(f.request("stop", true))).body.result.state).toBe(
			"teardown-confirmed",
		);
		expect(await f.independent()).toMatchObject({
			status: "erased",
			active: false,
		});
		expect(
			f.calls.filter(
				(call) => call.method === "POST" && call.path === "/sandboxes",
			),
		).toHaveLength(1);
		expect(
			f.calls
				.filter((call) => call.method === "DELETE")
				.map((call) => call.path),
		).toEqual([`/sandboxes/${f.handle}`]);
		expect(
			f.calls.filter((call) => call.path.startsWith("/named-snapshots/")),
		).not.toHaveLength(0);
		expect(configWrites(f)).toHaveLength(0);
		expect(process.env.BOAT_ORG).toBeUndefined();
		expect(
			JSON.stringify(
				Object.entries(process.env).sort(([a], [b]) => a.localeCompare(b)),
			) === environmentBefore,
		).toBe(true);
	});
}
describe.skipIf(!enabled)(
	"closed initial lifecycle host / actual owned PostgreSQL",
	initialHostPgTests,
);
async function assertRevocationPreserved(
	f: Fixture,
	kind: "funding" | "head" | "live",
) {
	const allocation = await f.readAllocation();
	if (kind === "head") {
		expect(allocation?.currentAttemptId).toBe("PUBLIC-revoked-head");
	}
	if (kind === "live") {
		expect(allocation?.status).toBe("closed");
	}
}

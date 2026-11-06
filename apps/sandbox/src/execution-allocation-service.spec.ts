import { CreateSandboxRequestToJSON } from "@boatdev/sdk";
import { describe, expect, it, vi } from "vitest";

import { pool } from "@meetploy/db";
import {
	executionAttemptRecordSchema,
	executionCanonicalHash,
} from "@meetploy/sandbox-core";

import * as boat from "./boat-runtime.js";
import {
	PrivateExecutionAllocationService,
	createPrivatePlatformExecutionProvisioner,
} from "./execution-allocation-service.js";
import { PrivateExecutionControllerService } from "./execution-controller-service.js";
import { executionLedgerStore as persistedStore } from "./execution-ledger-store.js";
import {
	fixture,
	ownedPgFixture,
} from "./testing/execution-controller.fixture.js";

import type { ExecutionControllerRecipe } from "./testing/execution-certified-owner-pg.fixture.js";
import type {
	BoatApi,
	CreateRequest,
	CreateSandboxRequest,
} from "@boatdev/sdk";
import type { ExecutionAttemptRecord } from "@meetploy/sandbox-core";

const { BoatRuntime, PROVISION_TIMEOUT_MS } = boat;

function allocationFixture(
	base: ReturnType<typeof fixture> & {
		resourceOwnerRecipe?: ExecutionControllerRecipe;
	} = fixture(),
	readRecord?: () => Promise<ExecutionAttemptRecord | null>,
) {
	const f = base;
	f.setAttempt(
		executionAttemptRecordSchema.parse({
			...f.attempt(),
			status: "reserved",
			casRevision: 1,
			providerHandle: null,
			journal: { schemaVersion: 2, slots: {}, chunks: [] },
		}),
	);
	const recipe = base.resourceOwnerRecipe ?? {
		provider: "boat" as const,
		providerOrg: "owned-provider-org",
		template: "private-minimal",
		snapshotId: "snap-minimal",
		machineType: "large",
		platformControllerSha256: f.attempt().binding.platformControllerSha256,
		policyPublicationHash: "a".repeat(64),
		configurationPolicyRevision: 1,
	};
	const api = {
		getNamedSnapshot: vi.fn(async () => ({
			snapshot: {
				status: "ready",
				snapshotId: recipe.snapshotId,
			},
		})),
		create: vi.fn(async (_request: unknown) => {
			const row = readRecord ? await readRecord() : f.attempt();
			expect(row?.journal.slots.create?.state).toBe("intent");
			expect(row?.journal.creation?.recipe.snapshotId).toBe(recipe.snapshotId);
			return { sandbox: { id: "bx_privatefixture", state: "running" } };
		}),
		get: vi.fn(async (_request: unknown) => ({
			sandbox: { id: "bx_privatefixture", state: "running" },
		})),
		update: vi.fn(async () => ({})),
		resume: vi.fn(async () => ({})),
	};
	const runtime = new BoatRuntime({
		api: api as unknown as BoatApi,
		org: recipe.providerOrg,
		readyTimeoutMs: 100,
	});
	const options = {
		...f.options,
		runtime,
		loadRecipe: vi.fn(async () => recipe),
	};
	const service = new PrivateExecutionAllocationService(options);
	return { ...f, api, recipe, runtime, options, allocation: service };
}

describe("actual private physical-create caller with real BoatRuntime and synthetic SDK/Source", () => {
	it("persists exact intent before the sole POST and known handle before readiness, with EMPTY env and no reuse/tagging", async () => {
		const f = allocationFixture();
		const receipt = await f.allocation.allocate(f.scope, "attempt");
		expect(f.api.create).toHaveBeenCalledTimes(1);
		const request = f.api.create.mock.calls[0][0] as {
			idempotencyKey: string;
			org: string;
			createSandboxRequest: {
				env: object;
				noEnv: boolean;
				ttlSeconds: number;
				from: string;
			};
		};
		expect(request.org).toBe(f.recipe.providerOrg);
		expect(request.createSandboxRequest.env).toEqual({});
		expect(request.createSandboxRequest.noEnv).toBe(true);
		expect(request.createSandboxRequest.from).toBe(f.recipe.template);
		expect(request.idempotencyKey).toBe(
			f.attempt().journal.slots.create?.idempotencyKey,
		);
		expect(receipt.providerHandle).toBe("bx_privatefixture");
		expect(f.attempt().journal.slots.create?.state).toBe("committed");
		expect(f.attempt().journal.creation?.absoluteExpiresAt).toBe(
			f.initial.executionExpiresAt,
		);
		expect(request.createSandboxRequest.ttlSeconds).toBeLessThanOrEqual(270);
		expect(f.api.resume).not.toHaveBeenCalled();
		expect(f.api.update).not.toHaveBeenCalled();
		expect(f.files.size).toBe(0);
		const again = await f.allocation.allocate(f.scope, "attempt");
		expect(again).toEqual(receipt);
		expect(f.api.create).toHaveBeenCalledTimes(1);
	});
	it("ambiguous POST retains original unknown hold and NEVER repeats POST or adopts another handle", async () => {
		const f = allocationFixture();
		f.api.create.mockRejectedValueOnce(new Error("lost POST ACK"));
		await expect(f.allocation.allocate(f.scope, "attempt")).rejects.toThrow();
		expect(f.attempt().journal.slots.create?.state).toBe("unknown");
		expect(f.attempt().providerHandle).toBeNull();
		await expect(f.allocation.allocate(f.scope, "attempt")).rejects.toThrow();
		expect(f.api.create).toHaveBeenCalledTimes(1);
		expect(f.api.resume).not.toHaveBeenCalled();
	});
	it("synchronous actual-lock loss in SDK POST method lookup blocks the POST after durable intent", async () => {
		const f = allocationFixture();
		const create = f.api.create;
		Object.defineProperty(f.api, "create", {
			configurable: true,
			get: () => {
				f.loseLock();
				return create;
			},
		});
		await expect(f.allocation.allocate(f.scope, "attempt")).rejects.toThrow();
		expect(create).not.toHaveBeenCalled();
		expect(f.attempt().journal.slots.create?.state).toBe("intent");
	});
	it("parent revision mismatch blocks ALL provider lookup/create before intent", async () => {
		const f = allocationFixture();
		f.attempt().binding.source.parentContentRevision++;
		f.initial.parentContentRevision++;
		await expect(f.allocation.allocate(f.scope, "attempt")).rejects.toThrow();
		expect(f.api.getNamedSnapshot).not.toHaveBeenCalled();
		expect(f.api.create).not.toHaveBeenCalled();
	});
	it("requires a current exact operator recipe/policy pin, not a project/default image or caller boolean", async () => {
		for (const drift of ["snapshot", "source-policy", "helper"]) {
			const f = allocationFixture();
			if (drift === "snapshot") {
				f.api.getNamedSnapshot.mockResolvedValue({
					snapshot: { status: "ready", snapshotId: "changed" },
				});
			}
			if (drift === "source-policy") {
				f.recipe.policyPublicationHash = "b".repeat(64);
			}
			if (drift === "helper") {
				f.recipe.platformControllerSha256 = "b".repeat(64);
			}
			await expect(f.allocation.allocate(f.scope, "attempt")).rejects.toThrow();
			expect(f.api.create).not.toHaveBeenCalled();
		}
	});
	it("records positive physical custody even if Source admission expires during the POST, but cannot continue", async () => {
		const f = allocationFixture();
		let wall = Date.now();
		const clock = vi.spyOn(Date, "now").mockImplementation(() => wall);
		f.api.create.mockImplementation(async () => {
			wall += 31000;
			return { sandbox: { id: "bx_privatefixture", state: "running" } };
		});
		try {
			await expect(f.allocation.allocate(f.scope, "attempt")).rejects.toThrow();
			expect(f.attempt().providerHandle).toBe("bx_privatefixture");
			expect(f.attempt().journal.slots.create?.state).toBe("committed");
			expect(f.api.get).not.toHaveBeenCalled();
			expect(f.api.update).not.toHaveBeenCalled();
			const receipt = await f.allocation.allocate(f.scope, "attempt");
			expect(receipt.providerHandle).toBe("bx_privatefixture");
			expect(f.api.create).toHaveBeenCalledTimes(1);
		} finally {
			clock.mockRestore();
		}
	});
	it("a lost handle-persistence ACK reads the exact durable receipt, never repeats POST", async () => {
		const f = allocationFixture();
		const update = f.options.store.updateAttempt;
		let lose = true;
		f.options.store.updateAttempt = async (scope, cas, next, fence) => {
			await update(scope, cas, next, fence);
			if (lose && next.providerHandle) {
				lose = false;
				throw new Error("lost custody commit ACK");
			}
		};
		await expect(f.allocation.allocate(f.scope, "attempt")).rejects.toThrow();
		const saved = f.attempt().journal.slots.create;
		expect(saved?.state).toBe("committed");
		const receipt = await f.allocation.allocate(f.scope, "attempt");
		expect(receipt.receiptId).toBe(saved?.receiptId);
		expect(f.api.create).toHaveBeenCalledTimes(1);
	});
	it("known physical custody does not bypass current Source funding on receipt replay", async () => {
		const f = allocationFixture();
		await f.allocation.allocate(f.scope, "attempt");
		f.revokeFunding();
		await expect(f.allocation.allocate(f.scope, "attempt")).rejects.toThrow();
		expect(f.api.create).toHaveBeenCalledTimes(1);
	});
	it("a slow reservation cannot silently mutate the frozen request or extend the original deadline", async () => {
		const f = allocationFixture();
		let wall = Date.now();
		const clock = vi.spyOn(Date, "now").mockImplementation(() => wall);
		const update = f.options.store.updateAttempt;
		f.options.store.updateAttempt = async (scope, cas, next, fence) => {
			await update(scope, cas, next, fence);
			if (next.journal.slots.create?.state === "intent") {
				wall += 31000;
			}
		};
		try {
			await expect(f.allocation.allocate(f.scope, "attempt")).rejects.toThrow();
			expect(f.api.create).not.toHaveBeenCalled();
			expect(f.attempt().journal.creation?.absoluteExpiresAt).toBe(
				f.initial.executionExpiresAt,
			);
		} finally {
			clock.mockRestore();
		}
	});
	it("the stored create body/context remains immutable through the known receipt", async () => {
		const f = allocationFixture();
		await f.allocation.allocate(f.scope, "attempt");
		const context = f.attempt().journal.creation!;
		expect(context.requestHash).toBe(
			f.attempt().journal.slots.create?.requestHash,
		);
		expect(
			executionCanonicalHash("private-controller-recipe", context.recipe),
		).toBe(executionCanonicalHash("private-controller-recipe", f.recipe));
	});
});

async function actualPersistedCreateAndController() {
	const base = await ownedPgFixture(false, true);
	const f = allocationFixture(base, () =>
		persistedStore.attempt(base.scope, base.attemptId),
	);
	const allocator = new PrivateExecutionAllocationService({
		...f.options,
		store: persistedStore,
	});
	const controller = new PrivateExecutionControllerService({
		...base.options,
		store: persistedStore,
	});
	try {
		const created = await allocator.allocate(base.scope, base.attemptId);
		expect(created.providerHandle).toBe("bx_privatefixture");
		const stored = (await persistedStore.attempt(base.scope, base.attemptId))!;
		expect(stored.journal.creation?.recipe).toEqual(f.recipe);
		expect(stored.journal.slots.create?.state).toBe("committed");
		const ready = await controller.install(base.scope, base.attemptId);
		expect(ready.subject.attemptId).toBe(base.attemptId);
		expect(
			(await persistedStore.attempt(base.scope, base.attemptId))!.journal
				.controllerReadyEvidence,
		).toEqual(ready);
		expect(f.api.create).toHaveBeenCalledTimes(1);
		expect(base.runtime.exec).toHaveBeenCalledTimes(1);
		const altered = executionAttemptRecordSchema.parse({
			...stored,
			casRevision: stored.casRevision + 1,
			journal: {
				...stored.journal,
				creation: {
					...stored.journal.creation!,
					recipe: {
						...stored.journal.creation!.recipe,
						snapshotId: "different",
					},
				},
			},
		});
		await expect(
			persistedStore.withAllocationLock(base.scope, () =>
				persistedStore.updateAttempt(base.scope, stored.casRevision, altered),
			),
		).rejects.toThrow();
	} finally {
		await base.cleanup();
	}
}
it.skipIf(process.env.PLOY_EXECUTION_LEDGER_PG_TEST !== "1")(
	"real PG allocate→known custody→controller composition has no nested locks or app bootstrap",
	actualPersistedCreateAndController,
	30000,
);
async function actualLostLockBeforePhysicalPost() {
	const base = await ownedPgFixture(false, true);
	const f = allocationFixture(base, () =>
		persistedStore.attempt(base.scope, base.attemptId),
	);
	let pid: number | undefined;
	const capture: Parameters<typeof pool.on>[1] = (client) => {
		pid = (client as unknown as { processID: number }).processID;
		pool.removeListener("acquire", capture);
	};
	const update = persistedStore.updateAttempt;
	const store = {
		...persistedStore,
		updateAttempt: async (...args: Parameters<typeof update>) => {
			await Reflect.apply(update, persistedStore, args);
			if (args[2].journal.slots.create?.state === "intent") {
				if (!pid) {
					throw new Error("missing lock PID");
				}
				await pool.query("SELECT pg_terminate_backend($1)", [pid]);
			}
		},
	};
	try {
		pool.on("acquire", capture);
		await expect(
			new PrivateExecutionAllocationService({ ...f.options, store }).allocate(
				base.scope,
				base.attemptId,
			),
		).rejects.toThrow();
		expect(f.api.create).not.toHaveBeenCalled();
		expect(
			(await persistedStore.attempt(base.scope, base.attemptId))!.journal.slots
				.create?.state,
		).toBe("intent");
		await expect(
			new PrivateExecutionAllocationService({
				...f.options,
				store: persistedStore,
			}).allocate(base.scope, base.attemptId),
		).rejects.toThrow();
		expect(f.api.create).not.toHaveBeenCalled();
	} finally {
		pool.removeListener("acquire", capture);
		await base.cleanup();
	}
}
it.skipIf(process.env.PLOY_EXECUTION_LEDGER_PG_TEST !== "1")(
	"actual PG loss after durable create intent blocks the provider POST and cannot replay",
	actualLostLockBeforePhysicalPost,
	30000,
);
async function actualAmbiguousCustodyCommit() {
	const base = await ownedPgFixture(false, true);
	const f = allocationFixture(base, () =>
		persistedStore.attempt(base.scope, base.attemptId),
	);
	let lose = true;
	const update = persistedStore.updateAttempt;
	const store = {
		...persistedStore,
		updateAttempt: async (...args: Parameters<typeof update>) => {
			await Reflect.apply(update, persistedStore, args);
			if (lose && args[2].providerHandle) {
				lose = false;
				throw new Error("lost actual custody commit ACK");
			}
		},
	};
	try {
		const allocator = new PrivateExecutionAllocationService({
			...f.options,
			store,
		});
		await expect(
			allocator.allocate(base.scope, base.attemptId),
		).rejects.toThrow();
		const saved = (await persistedStore.attempt(base.scope, base.attemptId))!;
		expect(saved.providerHandle).toBe("bx_privatefixture");
		expect(saved.journal.slots.create?.state).toBe("committed");
		const receipt = await allocator.allocate(base.scope, base.attemptId);
		expect(receipt.receiptId).toBe(saved.journal.slots.create?.receiptId);
		expect(f.api.create).toHaveBeenCalledTimes(1);
	} finally {
		await base.cleanup();
	}
}
it.skipIf(process.env.PLOY_EXECUTION_LEDGER_PG_TEST !== "1")(
	"actual ambiguous custody CAS reads its committed receipt with no second physical create",
	actualAmbiguousCustodyCommit,
	30000,
);

async function actualConfiguredProvisioner() {
	const base = await ownedPgFixture(false, true);
	const f = allocationFixture(base, () =>
		persistedStore.attempt(base.scope, base.attemptId),
	);
	const signers = await base.options.loadSigners();
	try {
		vi.spyOn(boat, "createBoatApi").mockReturnValue(base.resourceOwnerApi);
		vi.stubEnv(
			"PLOY_EXECUTION_REQUEST_SIGNERS_JSON",
			JSON.stringify({
				[base.issuer.publicMetadata.requestPrivateKeyRef]:
					signers.request.privateKey,
			}),
		);
		vi.stubEnv(
			"PLOY_EXECUTION_CONTROLLER_SIGNERS_JSON",
			JSON.stringify({
				[`${signers.evidence.issuerId}:${signers.evidence.keyId}:${signers.evidence.keyRevision}`]:
					signers.evidence.privateKey,
			}),
		);
		vi.stubEnv("PLOY_EXECUTION_CONTROLLER_RECIPES_JSON", "");
		vi.stubGlobal("fetch", base.options.transport);
		vi.spyOn(f.runtime, "writeFile").mockImplementation(base.runtime.writeFile);
		vi.spyOn(f.runtime, "exec").mockImplementation(base.runtime.exec);
		vi.spyOn(f.runtime, "inspectState").mockImplementation(
			base.runtime.inspectState,
		);
		const provisioner = createPrivatePlatformExecutionProvisioner(f.runtime);
		await expect(
			provisioner.provision(base.scope, base.attemptId),
		).rejects.toThrow();
		expect(f.api.create).not.toHaveBeenCalled();
		vi.stubEnv(
			"PLOY_EXECUTION_CONTROLLER_RECIPES_JSON",
			JSON.stringify({ [base.issuer.backendDeploymentId]: f.recipe }),
		);
		const ready = await provisioner.provision(base.scope, base.attemptId);
		expect(ready.subject.allocationId).toBe(base.scope.allocationId);
		expect(
			(await persistedStore.attempt(base.scope, base.attemptId))!.journal
				.controllerReadyEvidence,
		).toEqual(ready);
		expect(f.api.create).toHaveBeenCalledTimes(1);
		const sent = f.api.create.mock.calls[0][0] as CapturedBoatCreate;
		expect(sent.createSandboxRequest.snapshots).toBe(false);
		expect(
			CreateSandboxRequestToJSON(sent.createSandboxRequest).snapshots,
		).toBe(false);
		expect(base.runtime.exec).toHaveBeenCalledTimes(1);
		for (const content of base.files.values()) {
			for (const secret of base.secrets) {
				expect(content).not.toContain(secret);
			}
		}
	} finally {
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		vi.unstubAllEnvs();
		await base.cleanup();
	}
}
it.skipIf(process.env.PLOY_EXECUTION_LEDGER_PG_TEST !== "1")(
	"configured real-store provisioner composes actual SDK create then independently fenced controller install, without key upload",
	actualConfiguredProvisioner,
	30000,
);

it("dispatch-window TTL also reserves the actual 120s provider request budget, not an invented 20s bound", () => {
	const original = 301000,
		grantEnd = 31000;
	expect(PROVISION_TIMEOUT_MS).toBe(120000);
	const ttl = Math.floor((original - grantEnd - PROVISION_TIMEOUT_MS) / 1000);
	for (const acceptedAt of [
		grantEnd - 1,
		grantEnd + 20000,
		grantEnd + PROVISION_TIMEOUT_MS,
	]) {
		expect(acceptedAt + ttl * 1000).toBeLessThanOrEqual(original);
	}
	// Client timeout does NOT prove acceptance stopped. Late receipt must never certify absolute provider expiry.
	expect(grantEnd + PROVISION_TIMEOUT_MS + 1000 + ttl * 1000).toBeGreaterThan(
		original,
	);
});
it("relative TTL receipt explicitly cannot claim verified provider absolute expiry", async () => {
	const f = allocationFixture();
	const receipt = await f.allocation.allocate(f.scope, "attempt");
	expect(receipt.originalExecutionExpiresAt).toBe(f.initial.executionExpiresAt);
	expect(receipt.providerExpiryVerified).toBe(false);
});

it("template/state SDK getters cannot dispatch a provider read after synchronous authority loss", async () => {
	for (const operation of ["getNamedSnapshot", "get"] as const) {
		const f = allocationFixture();
		const method = f.api[operation];
		Object.defineProperty(f.api, operation, {
			configurable: true,
			get: () => {
				f.loseLock();
				return method;
			},
		});
		await expect(f.allocation.allocate(f.scope, "attempt")).rejects.toThrow();
		expect(method).not.toHaveBeenCalled();
		if (operation === "getNamedSnapshot") {
			expect(f.api.create).not.toHaveBeenCalled();
		} else {
			expect(f.api.create).toHaveBeenCalledTimes(1);
		}
	}
});
it("Source grant expiry during template verification cannot reserve or dispatch a physical create", async () => {
	const f = allocationFixture();
	let wall = Date.now();
	const clock = vi.spyOn(Date, "now").mockImplementation(() => wall);
	f.api.getNamedSnapshot.mockImplementation(async () => {
		wall += 31000;
		return { snapshot: { status: "ready", snapshotId: "snap-minimal" } };
	});
	try {
		await expect(f.allocation.allocate(f.scope, "attempt")).rejects.toThrow();
		expect(f.api.create).not.toHaveBeenCalled();
		expect(f.attempt().journal.slots.create).toBeUndefined();
	} finally {
		clock.mockRestore();
	}
});
it("a stopped/not-ready private allocation is never resumed or replaced", async () => {
	const f = allocationFixture();
	f.api.get.mockResolvedValue({
		sandbox: { id: "bx_privatefixture", state: "stopped" },
	});
	await expect(f.allocation.allocate(f.scope, "attempt")).rejects.toThrow();
	expect(f.attempt().journal.slots.create?.state).toBe("committed");
	await f.allocation.allocate(f.scope, "attempt"); // metadata-only read, not a retry of creation/readiness.
	expect(f.api.create).toHaveBeenCalledTimes(1);
	expect(f.api.resume).not.toHaveBeenCalled();
});

async function actualConcurrentTerminationWaitsForCustody() {
	const base = await ownedPgFixture(false, true);
	const f = allocationFixture(base, () =>
		persistedStore.attempt(base.scope, base.attemptId),
	);
	const allocator = new PrivateExecutionAllocationService({
		...f.options,
		store: persistedStore,
	});
	const key = JSON.stringify([
		"profile-free-execution-v2",
		base.scope.organizationId,
		base.scope.projectId,
		base.scope.allocationId,
	]);
	const handle = `bx_${base.attemptId.replaceAll("-", "")}`;
	let termination: Promise<void> | undefined;
	let closed = false;
	f.api.create.mockImplementation(async () => {
		termination = (async () => {
			const client = await pool.connect();
			try {
				await client.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [
					key,
				]);
				const row = await client.query(
					"SELECT provider_handle, journal FROM execution_attempt WHERE id=$1",
					[base.attemptId],
				);
				expect(row.rows[0].provider_handle).toBe(handle);
				expect(row.rows[0].journal.slots.create.state).toBe("committed");
				await client.query(
					"UPDATE execution_allocation SET status='closed' WHERE id=$1",
					[base.scope.allocationId],
				);
				closed = true;
			} finally {
				await client.query(
					"SELECT pg_advisory_unlock(hashtextextended($1, 0))",
					[key],
				);
				client.release();
			}
		})();
		void termination.catch(() => undefined);
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(closed).toBe(false);
		return { sandbox: { id: handle, state: "running" } };
	});
	try {
		const receipt = await allocator.allocate(base.scope, base.attemptId);
		await termination;
		expect(receipt.providerHandle).toBe(handle);
		expect(closed).toBe(true);
		expect(
			(await persistedStore.attempt(base.scope, base.attemptId))!.journal.slots
				.create?.state,
		).toBe("committed");
		await expect(
			allocator.allocate(base.scope, base.attemptId),
		).rejects.toThrow();
		expect(f.api.create).toHaveBeenCalledTimes(1);
	} finally {
		try {
			await termination;
		} finally {
			await base.cleanup();
		}
	}
}
it.skipIf(process.env.PLOY_EXECUTION_LEDGER_PG_TEST !== "1")(
	"real concurrent authoritative termination waits behind custody commit instead of discarding the known handle",
	actualConcurrentTerminationWaitsForCustody,
	30000,
);
async function freshInitialSnapshotRequest() {
	const f = allocationFixture();
	const receipt = await f.allocation.allocate(f.scope, "attempt");
	const sent = f.api.create.mock.calls[0][0] as CapturedBoatCreate;
	expect(sent.createSandboxRequest.snapshots).toBe(false);
	expect(CreateSandboxRequestToJSON(sent.createSandboxRequest).snapshots).toBe(
		false,
	);
	expect(sent.createSandboxRequest.env).toEqual({});
	expect(sent.createSandboxRequest.noEnv).toBe(true);
	expect(sent.createSandboxRequest.from).toBe(f.recipe.template);
	expect(receipt.requestHash).toBe(
		f.attempt().journal.slots.create?.requestHash,
	);
	expect(f.api.create).toHaveBeenCalledTimes(1);
}

it(
	"fresh INITIAL provider body explicitly disables automatic snapshots",
	freshInitialSnapshotRequest,
);
type CapturedBoatCreate = CreateRequest & {
	createSandboxRequest: CreateSandboxRequest;
};

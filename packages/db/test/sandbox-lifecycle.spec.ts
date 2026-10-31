import { createHash } from "node:crypto";

import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { dbStore } from "../../../apps/sandbox/src/manager.js";
import { SandboxManager } from "../../sandbox-core/src/manager.js";
import { relations } from "../src/relations.js";

import type {
	SandboxRuntime,
	RuntimeLaunchSpec,
} from "../../sandbox-core/src/runtime.js";
import type { db as Database } from "../src/db.js";
import type {
	SandboxScope,
	SandboxLaunchOptions,
	SandboxCreationAttempt,
} from "@meetploy/shared";

beforeAll(prepareFixture);
afterAll(closeFixture);

const fixture = vi.hoisted(() => {
	const previousProvider = process.env.SANDBOX_PROVIDER;
	process.env.SANDBOX_PROVIDER = "docker";
	return {
		previousProvider,
		pool: undefined as unknown as pg.Pool,
		database: undefined as unknown as typeof Database,
	};
});
vi.mock("@meetploy/db", async (original) => ({
	...(await original<Record<string, unknown>>()),
	pool: new Proxy({} as pg.Pool, {
		get: (_target, key) => {
			const value = Reflect.get(fixture.pool, key);
			return typeof value === "function" ? value.bind(fixture.pool) : value;
		},
	}),
	db: new Proxy({} as typeof Database, {
		get: (_target, key) => {
			const value = Reflect.get(fixture.database, key);
			return typeof value === "function" ? value.bind(fixture.database) : value;
		},
	}),
}));

function scope(externalId: string): SandboxScope {
	return {
		organizationId: "fixture-org",
		projectId: "fixture-project",
		bindingName: "SANDBOX",
		externalId,
	};
}
async function create(externalId: string) {
	return await dbStore.create(scope(externalId), {
		image: "fixture-image",
		volumeName: "fixture-volume",
		sleepAfterS: 600,
		keepAlive: false,
	});
}

// Opt-in, dedicated max1 connection and a session-local temp table only; no public reads or DDL.

describe.skipIf(process.env.PLOY_SANDBOX_LIFECYCLE_DB_TEST !== "1")(
	"sandbox manager with real autocommit persistence",
	() => {
		it("reuses the committed provider handle after failed env setup and marks running only after initialization", async () => {
			const target = scope("manager-retry");
			const seen: string[] = [];
			let fail = true;
			const launch = vi.fn(async () => "vm-manager-receipt");
			const writeFile = vi.fn(async (handle: string) => {
				const stored = await dbStore.find(target);
				expect(stored).toMatchObject({
					containerId: handle,
					status: "provisioning",
					launchPolicyKey: "manager-policy-1",
				});
				seen.push(stored!.status);
				if (fail) {
					fail = false;
					throw new Error("provider-env-upload-failed");
				}
			});
			const runtime: SandboxRuntime = {
				name: "fixture",
				workdir: "/workspace",
				procDir: "/processes",
				secretEnvFile: "/private.env",
				isAvailable: async () => true,
				launch,
				state: async () => "running",
				startedAt: async () => null,
				exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
				execStream: () => {
					throw new Error("unused fixture stream");
				},
				execDetached: async () => {},
				writeFile,
				stop: vi.fn(async () => {}),
				destroy: vi.fn(async () => {}),
			};
			const options = {
				store: dbStore,
				runtime,
				prepareLaunch: async () => ({
					env: {},
					privateEnv: { BOOT: "fixture" },
					secretEnv: { TOKEN: "fixture-only" },
				}),
			};
			const firstManager = new SandboxManager(options);
			await expect(
				firstManager.ensureRunning(target, {
					launchPolicyKey: "manager-policy-1",
				}),
			).rejects.toThrow();
			const receipt = await dbStore.find(target);
			expect(receipt).toMatchObject({
				containerId: "vm-manager-receipt",
				status: "provisioning",
				launchPolicyKey: "manager-policy-1",
			});
			const nextManager = new SandboxManager(options);
			await expect(
				nextManager.ensureRunning(target, {
					launchPolicyKey: "manager-policy-1",
				}),
			).resolves.toMatchObject({
				id: receipt!.id,
				containerId: "vm-manager-receipt",
				status: "running",
				launchPolicyKey: "manager-policy-1",
			});
			expect(launch).toHaveBeenCalledOnce();
			expect(writeFile).toHaveBeenCalledTimes(3);
			expect(seen).toEqual(["provisioning", "provisioning", "provisioning"]);
			await expect(
				nextManager.ensureRunning(target, {
					launchPolicyKey: "manager-policy-1",
				}),
			).resolves.toMatchObject({ status: "running" });
			expect(writeFile).toHaveBeenCalledTimes(3);
			expect(launch).toHaveBeenCalledOnce();
			expect(runtime.stop).not.toHaveBeenCalled();
			expect(runtime.destroy).not.toHaveBeenCalled();
			expect(fixture.pool.totalCount).toBe(1);
			expect(fixture.pool.waitingCount).toBe(0);
		});
	},
);

describe.skipIf(process.env.PLOY_SANDBOX_LIFECYCLE_DB_TEST !== "1")(
	"sandbox lifecycle PostgreSQL durability",
	() => {
		// File-scoped fixture retains the same isolated max1 connection across suites.

		it("keeps a durable receipt when later environment initialization fails", async () => {
			await expect(
				dbStore.withLifecycleLock!(scope("receipt"), async () => {
					const record = await create("receipt");
					await dbStore.update(record.id, {
						containerId: "vm-success",
						status: "provisioning",
						launchPolicyKey: "policy-1",
					});
					throw new Error("secret-env-write-failed");
				}),
			).rejects.toThrow("secret-env-write-failed");
			expect(await dbStore.find(scope("receipt"))).toMatchObject({
				containerId: "vm-success",
				status: "provisioning",
				launchPolicyKey: "policy-1",
			});
			expect(fixture.pool.totalCount).toBe(1);
			expect(fixture.pool.waitingCount).toBe(0);
		});

		it("persists and clears launch policy generations without a second pool connection", async () => {
			await dbStore.withLifecycleLock!(scope("policy"), async () => {
				const record = await create("policy");
				expect(
					(await dbStore.update(record.id, { launchPolicyKey: "policy-2" }))
						.launchPolicyKey,
				).toBe("policy-2");
				expect((await dbStore.find(scope("policy")))?.launchPolicyKey).toBe(
					"policy-2",
				);
				expect(
					(await dbStore.update(record.id, { launchPolicyKey: null }))
						.launchPolicyKey,
				).toBeNull();
			});
			expect(fixture.pool.totalCount).toBe(1);
		});

		it("releases the session lock after SQL failure without rolling back earlier successful statements", async () => {
			await expect(
				dbStore.withLifecycleLock!(scope("sql-failure"), async () => {
					const record = await create("sql-failure");
					await dbStore.update(record.id, {
						containerId: "vm-sql-receipt",
						launchPolicyKey: "policy-sql",
					});
					await dbStore.update(record.id, {
						volumeName: null as unknown as string,
					});
				}),
			).rejects.toThrow();
			expect(await dbStore.find(scope("sql-failure"))).toMatchObject({
				containerId: "vm-sql-receipt",
				launchPolicyKey: "policy-sql",
			});
			await expect(
				dbStore.withLifecycleLock!(
					scope("sql-failure"),
					async () => await dbStore.find(scope("sql-failure")),
				),
			).resolves.toMatchObject({ containerId: "vm-sql-receipt" });
			expect(fixture.pool.totalCount).toBe(1);
		});
	},
);
async function prepareFixture(): Promise<void> {
	if (process.env.PLOY_SANDBOX_LIFECYCLE_DB_TEST !== "1") {
		return;
	}
	fixture.pool = new pg.Pool({
		connectionString: lifecycleTestConnectionString(),
		max: 1,
		connectionTimeoutMillis: 1000,
		idleTimeoutMillis: 60000,
	});
	fixture.database = drizzle({ client: fixture.pool, relations });
	await fixture.pool.query(`CREATE TEMP TABLE sandbox (
		id text PRIMARY KEY, created_at timestamp NOT NULL DEFAULT now(), updated_at timestamp NOT NULL DEFAULT now(),
		organization_id text NOT NULL, project_id text NOT NULL, external_id text NOT NULL,
		status text NOT NULL DEFAULT 'provisioning', container_id text, volume_name text NOT NULL, image text NOT NULL,
		launch_policy_key text, creation_attempt jsonb, protected_lease jsonb, sleep_after_s integer NOT NULL DEFAULT 600, keep_alive boolean NOT NULL DEFAULT false,
		last_active_at timestamp NOT NULL DEFAULT now(), UNIQUE(project_id, external_id)
	)`);
}
async function closeFixture(): Promise<void> {
	try {
		await fixture.pool?.end();
	} finally {
		if (fixture.previousProvider === undefined) {
			delete process.env.SANDBOX_PROVIDER;
		} else {
			process.env.SANDBOX_PROVIDER = fixture.previousProvider;
		}
	}
}

describe.skipIf(process.env.PLOY_SANDBOX_LIFECYCLE_DB_TEST !== "1")(
	"lifecycle session lock cleanup",
	() => {
		it.each(["error", "not-held"] as const)(
			"discards the connection on %s unlock failure",
			assertDiscardedUnlockFailure,
		);
		it("rejects nested acquisition before taking another pool slot", async () => {
			await dbStore.withLifecycleLock!(scope("nested"), async () => {
				await expect(
					dbStore.withLifecycleLock!(
						scope("nested-inner"),
						async () => "unreachable",
					),
				).rejects.toThrow("Nested sandbox lifecycle locks");
			});
			expect(fixture.pool.totalCount).toBe(1);
			expect(fixture.pool.waitingCount).toBe(0);
		});
	},
);

async function assertDiscardedUnlockFailure(
	mode: "error" | "not-held",
): Promise<void> {
	const priorPool = fixture.pool;
	const priorDatabase = fixture.database;
	const isolated = new pg.Pool({
		connectionString: lifecycleTestConnectionString(),
		max: 1,
		connectionTimeoutMillis: 1000,
	});
	fixture.pool = isolated;
	fixture.database = drizzle({ client: isolated, relations });
	const client = await isolated.connect();
	const connect = vi
		.spyOn(isolated, "connect")
		.mockImplementationOnce(() => Promise.resolve(client));
	const release = vi.spyOn(client, "release");
	const query = client.query;
	if (mode === "error") {
		Object.defineProperty(client, "query", {
			configurable: true,
			writable: true,
			value: (...args: unknown[]) => {
				if (
					typeof args[0] === "string" &&
					args[0].includes("pg_advisory_unlock(")
				) {
					return Promise.reject(new Error("fixture unlock failure"));
				}
				return Reflect.apply(query, client, args);
			},
		});
	}
	try {
		await expect(
			dbStore.withLifecycleLock!(scope(`unlock-${mode}`), async () => {
				if (mode === "not-held") {
					await client.query("select pg_advisory_unlock_all()");
				}
				return "completed";
			}),
		).resolves.toBe("completed");
		expect(release).toHaveBeenCalledExactlyOnceWith(true);
		expect(isolated.totalCount).toBe(0);
		await expect(
			dbStore.withLifecycleLock!(
				scope(`recovered-${mode}`),
				async () => "healthy",
			),
		).resolves.toBe("healthy");
		expect(isolated.totalCount).toBe(1);
		expect(isolated.waitingCount).toBe(0);
	} finally {
		connect.mockRestore();
		release.mockRestore();
		await isolated.end();
		fixture.pool = priorPool;
		fixture.database = priorDatabase;
	}
}
function creationProvider(
	externalId: string,
	options: {
		lostAcks?: number;
		legacyNoReservation?: boolean;
		failAfterReceipt?: boolean;
	} = {},
) {
	const target = scope(externalId);
	const units = new Map<string, { handle: string; body: string }>();
	const live = new Set<string>();
	const requests: { key: string; body: string; requestHash: string }[] = [];
	const receipts: string[] = [];
	const writes: string[] = [];
	let lostAcks = options.lostAcks ?? 2;
	let afterReceiptFailure = options.failAfterReceipt ?? false;
	let prepGeneration = 0;
	const launch = vi.fn(async (spec: RuntimeLaunchSpec) => {
		const body = JSON.stringify({
			org: "fixture-provider-org",
			createSandboxRequest: {
				ttlSeconds: spec.ttlSeconds ?? 300,
				env: { ...spec.env },
				noEnv: true,
				type: spec.machineType ?? "small",
				from: spec.template ?? "fixture-template",
			},
		});
		const requestHash = createHash("sha256").update(body).digest("hex");
		expect(JSON.parse(body).createSandboxRequest.env).toEqual({});
		const binding = {
			snapshotId: spec.templateSnapshotId ?? null,
			profile: spec.capabilityProfile ?? null,
		};
		let key: string;
		if (options.legacyNoReservation) {
			key = `legacy-create-${requests.length + 1}`;
		} else {
			expect(spec.reserveCreation).toBeTypeOf("function");
			key = await spec.reserveCreation!(requestHash, binding);
			const stored = await dbStore.find(target);
			expect(stored?.creationAttempt).toMatchObject({
				key,
				requestHash,
				provider: "boat",
				binding,
				policyKey: "creation-policy-A",
				allocatedHandle: null,
			});
			expect(stored?.status).toBe("provisioning");
		}
		requests.push({ key, body, requestHash });
		let unit = units.get(key);
		if (!unit) {
			unit = { handle: `fixture-vm-${units.size + 1}`, body };
			units.set(key, unit);
			live.add(unit.handle);
		} else {
			expect(unit.body).toBe(body);
		}
		if (lostAcks-- > 0) {
			throw new Error("provider committed VM but create ACK was lost");
		}
		expect(live.has(unit.handle)).toBe(true);
		expect(spec.onAllocated).toBeTypeOf("function");
		await spec.onAllocated!(unit.handle);
		const receipt = await dbStore.find(target);
		expect(receipt).toMatchObject({
			containerId: unit.handle,
			status: "provisioning",
			launchPolicyKey: "creation-policy-A",
		});
		if (!options.legacyNoReservation) {
			expect(receipt?.creationAttempt?.allocatedHandle).toBe(unit.handle);
		}
		receipts.push(unit.handle);
		if (afterReceiptFailure) {
			afterReceiptFailure = false;
			throw new Error("provider readiness ACK lost after allocation receipt");
		}
		return unit.handle;
	});
	const runtime: SandboxRuntime = {
		name: "boat",
		workdir: "/workspace",
		procDir: "/processes",
		secretEnvFile: "/private.env",
		isAvailable: async () => true,
		launch,
		state: async (handle) => (live.has(handle) ? "running" : "missing"),
		startedAt: async () => null,
		exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
		execStream: () => {
			throw new Error("unused fixture stream");
		},
		execDetached: async () => {},
		writeFile: vi.fn(async (handle, _path, content) => {
			expect(receipts).toContain(handle);
			expect(await dbStore.find(target)).toMatchObject({
				containerId: handle,
				status: "provisioning",
			});
			writes.push(content);
		}),
		stop: vi.fn(async () => {}),
		destroy: vi.fn(async (handle) => {
			if (handle) {
				live.delete(handle);
			}
		}),
	};
	const launchOptions: SandboxLaunchOptions = {
		image: "boat-template:snapshot-A",
		template: "fixture-template",
		templateSnapshotId: "snapshot-A",
		capabilityProfile: "isolated",
		machineType: "small",
		ttlSeconds: 300,
		launchPolicyKey: "creation-policy-A",
	};
	const manager = () =>
		new SandboxManager({
			store: dbStore,
			runtime,
			prepareLaunch: async () => {
				prepGeneration += 1;
				return {
					env: {},
					privateEnv: { PRIVATE_BOOT: `private-token-${prepGeneration}` },
					secretEnv: { PRIVATE_AUTH: `secret-token-${prepGeneration}` },
				};
			},
		});
	return {
		target,
		units,
		live,
		requests,
		receipts,
		writes,
		runtime,
		launchOptions,
		manager,
	};
}

describe.skipIf(process.env.PLOY_SANDBOX_LIFECYCLE_DB_TEST !== "1")(
	"durable provider creation with PostgreSQL and process restarts",
	creationPostgresCases,
);

async function creationRetryPostgresOracle(): Promise<void> {
	const f = creationProvider("creation-restart");
	let firstAttempt: SandboxCreationAttempt | null | undefined;
	for (let attempt = 0; attempt < 2; attempt += 1) {
		await expect(
			f.manager().ensureRunning(f.target, f.launchOptions),
		).rejects.toThrow();
		const pending = await dbStore.find(f.target);
		expect(pending).toMatchObject({
			status: "provisioning",
			containerId: null,
		});
		expect(pending?.creationAttempt?.allocatedHandle).toBeNull();
		if (!firstAttempt) {
			firstAttempt = pending?.creationAttempt;
		} else {
			expect(pending?.creationAttempt).toEqual(firstAttempt);
		}
	}
	const record = await f.manager().ensureRunning(f.target, f.launchOptions);
	expect(record.status).toBe("running");
	expect(f.requests).toHaveLength(3);
	expect(f.units.size).toBe(1);
	expect(new Set(f.requests.map((request) => request.key)).size).toBe(1);
	expect(new Set(f.requests.map((request) => request.body)).size).toBe(1);
	expect(record.creationAttempt?.allocatedHandle).toBe(record.containerId);
	expect(Object.keys(record.creationAttempt).sort()).toEqual([
		"allocatedHandle",
		"binding",
		"createdAt",
		"key",
		"policyKey",
		"provider",
		"requestHash",
		"version",
	]);
	expect(f.receipts).toEqual([record.containerId]);
	expect(f.writes.join("\n")).toContain("private-token-3");
	expect(f.writes.join("\n")).toContain("secret-token-3");
	expect(JSON.stringify(record.creationAttempt)).not.toMatch(
		/private-token|secret-token|PRIVATE_BOOT|PRIVATE_AUTH|"env"/,
	);
	expect(fixture.pool.totalCount).toBe(1);
	expect(fixture.pool.waitingCount).toBe(0);
}
async function legacyCreationNegativeControl(): Promise<void> {
	const f = creationProvider("creation-legacy-control", {
		legacyNoReservation: true,
	});
	for (let retry = 0; retry < 2; retry += 1) {
		await expect(
			f.manager().ensureRunning(f.target, f.launchOptions),
		).rejects.toThrow();
	}
	await expect(
		f.manager().ensureRunning(f.target, f.launchOptions),
	).resolves.toMatchObject({ status: "running" });
	expect(f.units.size).toBe(3);
	expect(new Set(f.requests.map((request) => request.key)).size).toBe(3);
	expect((await dbStore.find(f.target))?.creationAttempt).toBeNull();
}
async function destroyedCreationGetsFreshKey(): Promise<void> {
	const f = creationProvider("creation-destroyed", { lostAcks: 0 });
	const first = await f.manager().ensureRunning(f.target, f.launchOptions);
	const oldKey = first.creationAttempt!.key;
	await expect(f.manager().destroy(f.target)).resolves.toBe(true);
	expect(await dbStore.find(f.target)).toMatchObject({
		status: "destroyed",
		containerId: null,
		creationAttempt: null,
	});
	expect(f.units.get(oldKey)?.handle).toBe(first.containerId);
	const next = await f.manager().ensureRunning(f.target, f.launchOptions);
	expect(next.creationAttempt?.key).not.toBe(oldKey);
	expect(next.containerId).not.toBe(first.containerId);
	expect(f.units.size).toBe(2);
	expect(f.live.size).toBe(1);
	expect(new Set(f.requests.map((request) => request.body)).size).toBe(1);
}
async function uncertainCreationRejectsDrift(
	label: string,
	patch: Partial<SandboxLaunchOptions>,
): Promise<void> {
	const f = creationProvider(`creation-drift-${label}`);
	await expect(
		f.manager().ensureRunning(f.target, f.launchOptions),
	).rejects.toThrow();
	const attempt = (await dbStore.find(f.target))?.creationAttempt;
	await expect(
		f.manager().ensureRunning(f.target, { ...f.launchOptions, ...patch }),
	).rejects.toMatchObject({
		context: { phase: "creation" },
		cause: expect.objectContaining({
			message: expect.stringContaining("changed"),
		}),
	});
	expect(f.requests).toHaveLength(1);
	expect(f.units.size).toBe(1);
	expect((await dbStore.find(f.target))?.creationAttempt).toEqual(attempt);
}
async function expiredCreationRemainsSticky(): Promise<void> {
	const f = creationProvider("creation-deadline");
	await expect(
		f.manager().ensureRunning(f.target, f.launchOptions),
	).rejects.toThrow();
	const record = (await dbStore.find(f.target))!;
	const expired = {
		...record.creationAttempt!,
		createdAt: Date.now() - 10 * 60 * 1000 - 1,
	};
	await dbStore.update(record.id, { creationAttempt: expired });
	for (let retry = 0; retry < 2; retry += 1) {
		await expect(
			f.manager().ensureRunning(f.target, f.launchOptions),
		).rejects.toMatchObject({
			context: { phase: "creation" },
			cause: expect.objectContaining({
				message: expect.stringContaining("deadline"),
			}),
		});
	}
	await expect(f.manager().destroy(f.target)).rejects.toThrow("unknown");
	expect((await dbStore.find(f.target))?.creationAttempt).toEqual(expired);
	expect(f.requests).toHaveLength(1);
	expect(f.units.size).toBe(1);
}
async function allocatedReceiptSurvivesReadinessFailure(): Promise<void> {
	const f = creationProvider("creation-known-receipt", {
		lostAcks: 0,
		failAfterReceipt: true,
	});
	await expect(
		f.manager().ensureRunning(f.target, f.launchOptions),
	).rejects.toMatchObject({
		context: { containerId: "fixture-vm-1", provider: "boat" },
	});
	const receipt = (await dbStore.find(f.target))!;
	expect(receipt).toMatchObject({
		status: "provisioning",
		containerId: "fixture-vm-1",
	});
	expect(receipt.creationAttempt?.allocatedHandle).toBe(receipt.containerId);
	await expect(
		f.manager().ensureRunning(f.target, f.launchOptions),
	).resolves.toMatchObject({
		status: "running",
		containerId: receipt.containerId,
	});
	expect(f.requests).toHaveLength(1);
	expect(f.units.size).toBe(1);
	expect(f.runtime.launch).toHaveBeenCalledOnce();
	expect(f.runtime.stop).not.toHaveBeenCalled();
	expect(f.runtime.destroy).not.toHaveBeenCalled();
}
function creationPostgresCases(): void {
	it(
		"retries two lost create ACKs across new managers without creating a second VM",
		creationRetryPostgresOracle,
	);
	it(
		"legacy provider without reservation reproduces three VMs as a negative control",
		legacyCreationNegativeControl,
	);
	it(
		"destroy and recreate uses a fresh key while provider retains its old key mapping",
		destroyedCreationGetsFreshKey,
	);
	it.each([
		["wire", { ttlSeconds: 301 }],
		["snapshot", { templateSnapshotId: "snapshot-B" }],
		["profile", { capabilityProfile: "task-supervisor" }],
		["policy", { launchPolicyKey: "creation-policy-B" }],
	] as const)(
		"%s drift rejects before another provider request or key",
		uncertainCreationRejectsDrift,
	);
	it(
		"ten-minute uncertainty deadline stays closed across restarts and cannot be reset by destroy",
		expiredCreationRemainsSticky,
	);
	it(
		"onAllocated receipt survives a lost readiness ACK without a new provider create",
		allocatedReceiptSurvivesReadinessFailure,
	);
}
function lifecycleTestConnectionString(): string {
	let url: URL;
	try {
		url = new URL(process.env.DATABASE_URL ?? "");
	} catch {
		throw new Error("Explicit owned local PostgreSQL fixture URL required");
	}
	if (
		!["postgres:", "postgresql:"].includes(url.protocol) ||
		!["127.0.0.1", "localhost"].includes(url.hostname) ||
		!/^[/]ploytest(?:_[a-z0-9_]+)?$/.test(url.pathname) ||
		url.search ||
		url.hash
	) {
		throw new Error("Explicit owned local PostgreSQL fixture URL required");
	}
	return url.toString();
}

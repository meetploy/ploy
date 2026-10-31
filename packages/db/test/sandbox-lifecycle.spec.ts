import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { dbStore } from "../../../apps/sandbox/src/manager.js";
import { SandboxManager } from "../../sandbox-core/src/manager.js";
import { relations } from "../src/relations.js";

import type { SandboxRuntime } from "../../sandbox-core/src/runtime.js";
import type { db as Database } from "../src/db.js";
import type { SandboxScope } from "@meetploy/shared";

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
		host: "127.0.0.1",
		port: 5433,
		user: "postgres",
		password: "pw",
		database: "ploytest",
		max: 1,
		connectionTimeoutMillis: 1000,
		idleTimeoutMillis: 60000,
	});
	fixture.database = drizzle({ client: fixture.pool, relations });
	await fixture.pool.query(`CREATE TEMP TABLE sandbox (
		id text PRIMARY KEY, created_at timestamp NOT NULL DEFAULT now(), updated_at timestamp NOT NULL DEFAULT now(),
		organization_id text NOT NULL, project_id text NOT NULL, external_id text NOT NULL,
		status text NOT NULL DEFAULT 'provisioning', container_id text, volume_name text NOT NULL, image text NOT NULL,
		launch_policy_key text, sleep_after_s integer NOT NULL DEFAULT 600, keep_alive boolean NOT NULL DEFAULT false,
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
		host: "127.0.0.1",
		port: 5433,
		user: "postgres",
		password: "pw",
		database: "ploytest",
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

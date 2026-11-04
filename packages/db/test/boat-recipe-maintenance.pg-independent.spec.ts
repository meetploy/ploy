import { createHash, randomUUID } from "node:crypto";

import { Pool } from "pg";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";

import { parseBoatRecipeMaintenanceRequest } from "@meetploy/shared";

import {
	performRecipeMaintenance,
	readRecipeMaintenance,
} from "../../../apps/sandbox/src/boat-recipe-maintenance-store.js";
import { planBoatSetupRecipe } from "../../../apps/sandbox/src/boat-recipe.js";

import type {
	BoatRecipeState,
	BoatSetupRecipe,
} from "../../../apps/sandbox/src/boat-recipe.js";
import type { BoatRecipeMaintenanceAction } from "@meetploy/shared";
import type { QueryConfig } from "pg";

const bridge = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock("@meetploy/db", () => ({
	pool: { query: (...args: unknown[]) => bridge.query(...args) },
	ProjectStatus: { ACTIVE: "active", INACTIVE: "inactive", DELETED: "deleted" },
	OrganizationStatus: {
		ACTIVE: "active",
		INACTIVE: "inactive",
		DELETED: "deleted",
	},
}));
const enabled = process.env.PLOY_NATIVE_MAINTENANCE_PG_TEST === "1";
const providerOrganization = "SYNTHETIC_OWNED_PROVIDER_ORG";
const digest = (text: string) =>
	`sha256:${createHash("sha256").update(text).digest("hex")}`;
let connection: Pool | undefined;
function database() {
	if (!connection) {
		throw new Error("Owned PG fixture is unavailable");
	}
	if (!preparedPools.has(connection)) {
		const schema = `native_fixture_${randomUUID().replaceAll("-", "")}`;
		if (!/^native_fixture_[a-f0-9]{32}$/.test(schema)) {
			throw new Error("Invalid owned schema name");
		}
		connection.options.options = `-c search_path=${schema}`;
		const originalQuery = connection.query.bind(connection);
		const ready = originalQuery(`CREATE SCHEMA "${schema}"`);
		connection.query = ((...args: Parameters<Pool["query"]>) =>
			ready.then(() =>
				Reflect.apply(originalQuery, connection, args),
			)) as Pool["query"];
		preparedPools.add(connection);
	}
	return connection;
}
async function stored(operationId: string) {
	const result = await database().query<{
		state: BoatRecipeState;
		token: string;
		lease_owner: string | null;
	}>(
		"SELECT state, 'v1:'||xmin::text AS token, lease_owner FROM sandbox_recipe_operation WHERE id=$1",
		[operationId],
	);
	expect(result.rows).toHaveLength(1);
	return result.rows[0];
}
async function fixture(expired = false) {
	const suffix = randomUUID();
	const scope = {
		organizationId: `org-${suffix}`,
		projectId: `project-${suffix}`,
		operationId: `op-${suffix}`,
	};
	const acceptedAt = Date.now() - (expired ? 600001 : 2000);
	const content = new Map([
		["setup-boat.sh", "fixture setup"],
		["runtime-bundle.mjs", "fixture runtime"],
		["runtime-manifest.json", "fixture manifest"],
		["cli-versions.json", "fixture versions"],
	]);
	const recipe: BoatSetupRecipe = {
		...scope,
		sourceKind: "boat-setup",
		boatOrg: providerOrganization,
		setupScript: "printf approved",
		sourceDigest: digest("printf approved"),
		runtimeBundleDigest: digest("fixture runtime"),
		cliVersions: { fixture: "1.0.0" },
		artifacts: [...content].map(([name, value]) => ({
			name,
			sha256: digest(value),
			contentBase64: Buffer.from(value).toString("base64"),
		})),
	};
	const state: BoatRecipeState = {
		...planBoatSetupRecipe(recipe, acceptedAt),
		phase: "setup",
		sandboxId: `bx_${suffix.replaceAll("-", "")}`,
	};
	await database().query(
		"INSERT INTO organization(id,status) VALUES($1,'active')",
		[scope.organizationId],
	);
	await database().query(
		"INSERT INTO project(id,organization_id,status) VALUES($1,$2,'active')",
		[scope.projectId, scope.organizationId],
	);
	await database().query(
		"INSERT INTO sandbox_recipe_operation(id,organization_id,project_id,idempotency_key,recipe_hash,source_digest,recipe,state,phase,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,'setup',$9::timestamp)",
		[
			scope.operationId,
			scope.organizationId,
			scope.projectId,
			`key-${suffix}`,
			state.recipeHash,
			recipe.sourceDigest,
			JSON.stringify(recipe),
			JSON.stringify(state),
			new Date(acceptedAt + 600000).toISOString(),
		],
	);
	const api = {
		get: vi.fn(async () => {
			const lease = await database().query<{ remaining: string }>(
				"SELECT extract(epoch FROM (lease_until-timezone('UTC',clock_timestamp())))*1000 AS remaining FROM sandbox_recipe_operation WHERE id=$1",
				[scope.operationId],
			);
			expect(Number(lease.rows[0].remaining)).toBeGreaterThan(0);
			expect(Number(lease.rows[0].remaining)).toBeLessThanOrEqual(60000);
			return {
				sandbox: {
					id: state.sandboxId,
					state: "running",
					setupStatus: "running",
					holdsCreatorLogins: false,
				},
			};
		}),
		writeFile: vi.fn(async (_request: unknown) => {
			const current = await stored(scope.operationId);
			expect(current.state.maintenance?.status).not.toBe("complete");
			expect(current.state.maintenance?.id).toBeTruthy();
		}),
		getNamedSnapshot: vi.fn(() => {
			throw new Error("Snapshot is forbidden");
		}),
		saveNamedSnapshot: vi.fn(() => {
			throw new Error("Snapshot is forbidden");
		}),
		resume: vi.fn(() => {
			throw new Error("Resume is forbidden");
		}),
		delete: vi.fn(() => {
			throw new Error("Deletion is forbidden");
		}),
	};
	const factory = vi.fn(() => api);
	const pins = async (
		action: BoatRecipeMaintenanceAction = "artifact-upload",
	) => {
		const row = await readRecipeMaintenance(scope);
		return parseBoatRecipeMaintenanceRequest(
			{
				organizationId: scope.organizationId,
				confirmation: scope.projectId,
				expectedPhase: "setup",
				expectedSourceDigest: row.sourceDigest,
				expectedRecipeHash: row.recipeHash,
				expectedSandboxId: state.sandboxId,
				expectedExpiresAt: row.exactExpiresAt,
				expectedCasToken: row.casToken,
				...(action === "setup-start" ? { releaseSetupGate: true } : {}),
			},
			action,
		);
	};
	const run = async (
		input: Awaited<ReturnType<typeof pins>>,
		action: BoatRecipeMaintenanceAction = "artifact-upload",
	) =>
		await performRecipeMaintenance(
			factory as unknown as Parameters<typeof performRecipeMaintenance>[0],
			scope,
			input,
			action,
		);
	return { scope, state, api, factory, pins, run };
}

describe.skipIf(!enabled)(
	"owned actual PG native maintenance invariants",
	() => {
		beforeAll(async () => {
			const text = process.env.PLOY_NATIVE_MAINTENANCE_PG_URL;
			if (!text) {
				throw new Error("Explicit owned local fixture URL required");
			}
			const url = new URL(text);
			if (
				url.protocol !== "postgres:" ||
				url.hostname !== "127.0.0.1" ||
				["5432", "5433", ""].includes(url.port) ||
				url.pathname !== "/native_maintenance_fixture" ||
				url.password !== "suneiro_fixture_only"
			) {
				throw new Error("Refusing non-owned PG fixture target");
			}
			connection = new Pool({
				connectionString: text,
				max: 4,
				connectionTimeoutMillis: 2000,
				query_timeout: 5000,
				statement_timeout: 5000,
			});
			await database()
				.query(`CREATE TABLE organization(id text PRIMARY KEY,status text NOT NULL);
CREATE TABLE project(id text PRIMARY KEY,organization_id text NOT NULL REFERENCES organization(id),status text NOT NULL);
CREATE TABLE sandbox_recipe_operation(id text PRIMARY KEY,organization_id text NOT NULL REFERENCES organization(id),project_id text NOT NULL REFERENCES project(id),idempotency_key text NOT NULL,recipe_hash text NOT NULL,source_digest text NOT NULL,recipe jsonb NOT NULL,state jsonb NOT NULL,phase text NOT NULL,error_code text,lease_owner text,lease_until timestamp,expires_at timestamp NOT NULL,created_at timestamp NOT NULL DEFAULT timezone('UTC',clock_timestamp()),updated_at timestamp NOT NULL DEFAULT timezone('UTC',clock_timestamp()));`);
		});
		beforeEach(() => {
			vi.stubEnv("TZ", "UTC");
			vi.stubEnv("BOAT_ORG", providerOrganization);
			bridge.query.mockImplementation(
				(query: string | QueryConfig, values?: unknown[]) =>
					database().query(query, values),
			);
		});
		afterEach(() => {
			vi.restoreAllMocks();
			vi.unstubAllEnvs();
		});
		afterAll(async () => {
			if (connection) {
				await connection.end();
			}
		});

		it("actual non-UTC PG sessions stage four files, advance raw xmin with frozen Date.now, and release ready separately", async () => {
			expect(
				(await database().query<{ TimeZone: string }>("SHOW TimeZone")).rows[0]
					.TimeZone,
			).toBe("Pacific/Honolulu");
			const f = await fixture();
			const before = await f.pins();
			expect(before.expectedCasToken).toBe(
				(await stored(f.scope.operationId)).token,
			);
			const fixed = Date.now();
			vi.spyOn(Date, "now").mockReturnValue(fixed);
			const upload = await f.run(before);
			expect(upload.maintenance.status).toBe("complete");
			expect(upload.maintenance.artifactsStaged).toBe(true);
			expect(upload.maintenance.setupGateReleased).toBe(false);
			expect(upload.maintenance.casToken).not.toBe(before.expectedCasToken);
			expect(upload.maintenance.casToken).toBe(
				(await stored(f.scope.operationId)).token,
			);
			expect(f.api.writeFile).toHaveBeenCalledTimes(4);
			const start = await f.run(await f.pins("setup-start"), "setup-start");
			expect(start.maintenance.setupGateReleased).toBe(true);
			expect(start.maintenance.casToken).not.toBe(upload.maintenance.casToken);
			expect(start.maintenance.expiresAt).toBe(before.expectedExpiresAt);
			expect(f.api.writeFile).toHaveBeenCalledTimes(5);
			expect(f.api.getNamedSnapshot).not.toHaveBeenCalled();
			expect(f.api.saveNamedSnapshot).not.toHaveBeenCalled();
		});
		it("actual concurrent callers holding the same CAS pin permit only one four-file upload", async () => {
			const f = await fixture();
			const pins = await f.pins();
			const results = await Promise.allSettled([f.run(pins), f.run(pins)]);
			expect(
				results.filter((result) => result.status === "fulfilled"),
			).toHaveLength(1);
			expect(f.factory).toHaveBeenCalledTimes(1);
			expect(f.api.writeFile).toHaveBeenCalledTimes(4);
		});
		it("stale actual xmin is rejected before constructing the provider SDK", async () => {
			const f = await fixture();
			const pins = await f.pins();
			await database().query(
				"UPDATE sandbox_recipe_operation SET updated_at=timezone('UTC',clock_timestamp()) WHERE id=$1",
				[f.scope.operationId],
			);
			await expect(f.run(pins)).rejects.toThrow();
			expect(f.factory).not.toHaveBeenCalled();
		});
		it("inactive organization or project prevents actual scope reads and provider construction", async () => {
			for (const kind of ["organization", "project"] as const) {
				const f = await fixture();
				const pins = await f.pins();
				if (kind === "organization") {
					await database().query(
						"UPDATE organization SET status='inactive' WHERE id=$1",
						[f.scope.organizationId],
					);
				} else {
					await database().query(
						"UPDATE project SET status='inactive' WHERE id=$1",
						[f.scope.projectId],
					);
				}
				await expect(f.run(pins)).rejects.toThrow();
				expect(f.factory).not.toHaveBeenCalled();
			}
		});
		it("organization revocation after the first acknowledged write prevents further effects and preserves uncertainty", async () => {
			const f = await fixture();
			f.api.writeFile.mockImplementationOnce(async () => {
				await database().query(
					"UPDATE organization SET status='inactive' WHERE id=$1",
					[f.scope.organizationId],
				);
			});
			await f.run(await f.pins()).catch(() => undefined);
			expect(f.api.writeFile).toHaveBeenCalledTimes(1);
			const row = await stored(f.scope.operationId);
			expect(row.state.maintenance?.status).not.toBe("complete");
			expect(row.state.setupGateReleased).not.toBe(true);
		});
		it("expired original operation cannot acquire authority or construct a provider", async () => {
			const f = await fixture(true);
			await expect(f.run(await f.pins())).rejects.toThrow();
			expect(f.factory).not.toHaveBeenCalled();
			expect((await stored(f.scope.operationId)).lease_owner).toBeNull();
		});
		it("authoritative UTC-naive lease handling does not depend on the Node process timezone", async () => {
			vi.stubEnv("TZ", "Asia/Tokyo");
			const f = await fixture();
			const result = await f.run(await f.pins());
			expect(result.maintenance.status).toBe("complete");
			expect(result.maintenance.artifactsStaged).toBe(true);
		});
	},
);
const preparedPools = new WeakSet<Pool>();

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
	createBoatRecipeRoutes,
	recipeOperationView,
} from "./boat-recipe-routes.js";
import {
	planBoatSetupRecipe,
	sha256,
	boatRecipeProvenance,
} from "./boat-recipe.js";

import type * as BoatRecipeModule from "./boat-recipe.js";
import type { tables } from "@meetploy/db";
import type * as DatabaseModule from "@meetploy/db";

const mocks = vi.hoisted(() => ({
	project: vi.fn(),
	operation: vi.fn(),
	update: vi.fn(),
	transaction: vi.fn(),
	advance: vi.fn(),
}));
vi.mock("@meetploy/db", async (original) => {
	const actual = await original<typeof DatabaseModule>();
	return {
		...actual,
		db: {
			query: {
				project: { findFirst: mocks.project },
				sandboxRecipeOperation: { findFirst: mocks.operation },
			},
			update: mocks.update,
			transaction: mocks.transaction,
		},
	};
});
vi.mock("./boat-recipe.js", async (original) => {
	const actual = await original<typeof BoatRecipeModule>();
	return { ...actual, advanceBoatRecipe: mocks.advance };
});

function fixture() {
	const recipe = {
		sourceKind: "boat-setup" as const,
		organizationId: "org-fixture",
		projectId: "project-fixture",
		operationId: "operation-fixture",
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
		boatOrg: "personal",
	};
	const state = planBoatSetupRecipe(recipe);
	return {
		id: recipe.operationId,
		organizationId: recipe.organizationId,
		projectId: recipe.projectId,
		idempotencyKey: "fixture-idempotency",
		recipeHash: state.recipeHash,
		sourceDigest: recipe.sourceDigest,
		recipe,
		state,
		phase: "pending",
		errorCode: null,
		leaseOwner: null,
		leaseUntil: null,
		expiresAt: new Date(Date.now() + 600_000),
		createdAt: new Date(),
		updatedAt: new Date(),
	} as unknown as typeof tables.sandboxRecipeOperation.$inferSelect;
}
function request(
	path: string,
	body?: unknown,
	token = "platform-fixture-token",
) {
	return createBoatRecipeRoutes({ api: {} as never }).request(path, {
		method: body ? "POST" : "GET",
		headers: {
			Authorization: `Bearer ${token}`,
			"Content-Type": "application/json",
		},
		body: body ? JSON.stringify(body) : undefined,
	});
}
const owner = {
	organizationId: "org-fixture",
	projectId: "project-fixture",
	confirmation: "project-fixture",
};

beforeEach(() => {
	vi.stubEnv("SANDBOX_AUTH_TOKEN", "platform-fixture-token");
	vi.stubEnv("SANDBOX_PROVIDER", "boat");
	vi.clearAllMocks();
	mocks.project.mockResolvedValue({ id: "project-fixture" });
	mocks.operation.mockResolvedValue(fixture());
});
afterEach(() => vi.unstubAllEnvs());

describe("private Boat recipe boundary", () => {
	test.each(["customer-sandbox-token", "", "different-platform-key"])(
		"refuses non-platform credential %j before reading scope",
		async (token) => {
			const response = await request(
				"/operation-fixture/advance",
				owner,
				token,
			);
			expect(response.status).toBe(401);
			expect(mocks.project).not.toHaveBeenCalled();
			expect(mocks.advance).not.toHaveBeenCalled();
		},
	);
	test("missing private helper token fails closed even outside production", async () => {
		vi.stubEnv("SANDBOX_AUTH_TOKEN", "");
		expect((await request("/operation-fixture", undefined)).status).toBe(401);
	});
	test("pins every read and mutation to the current project organization", async () => {
		mocks.project.mockResolvedValue(undefined);
		expect((await request("/operation-fixture/advance", owner)).status).toBe(
			404,
		);
		expect(mocks.operation).not.toHaveBeenCalled();
		expect(mocks.advance).not.toHaveBeenCalled();
	});
	test("rejects a different project confirmation before taking a lease", async () => {
		expect(
			(
				await request("/operation-fixture/advance", {
					...owner,
					confirmation: "another-project",
				})
			).status,
		).toBe(400);
		expect(mocks.update).not.toHaveBeenCalled();
	});
	test("does not start on Docker or fall back to a stock provider", async () => {
		vi.stubEnv("SANDBOX_PROVIDER", "docker");
		expect((await request("/operation-fixture/advance", owner)).status).toBe(
			409,
		);
		expect(mocks.advance).not.toHaveBeenCalled();
	});
	test("concurrent lease rejection performs no provider mutation", async () => {
		mocks.update.mockReturnValue({
			set: () => ({ where: () => ({ returning: async () => [] }) }),
		});
		expect((await request("/operation-fixture/advance", owner)).status).toBe(
			409,
		);
		expect(mocks.advance).not.toHaveBeenCalled();
	});
	test("metadata view never returns source, artifact bytes or provider wallet settings", () => {
		const row = fixture();
		const view = JSON.stringify(recipeOperationView(row));
		expect(view).not.toContain("printf approved");
		expect(view).not.toContain(Buffer.from("bundle").toString("base64"));
		expect(view).not.toContain("boatOrg");
		expect(view).toContain('"verifiedIsolation":false');
	});
	test("status never advances a provider operation", async () => {
		const response = await request(
			"/operation-fixture?organizationId=org-fixture&projectId=project-fixture",
		);
		expect(response.status).toBe(200);
		expect(response.headers.get("cache-control")).toBe("no-store");
		expect(mocks.operation).toHaveBeenCalledWith({
			where: {
				id: "operation-fixture",
				organizationId: "org-fixture",
				projectId: "project-fixture",
			},
		});
		expect(mocks.advance).not.toHaveBeenCalled();
	});
	test("provider errors are recorded as retryable metadata, not leaked source logs", async () => {
		const row = fixture();
		const saves: Record<string, unknown>[] = [];
		mocks.update.mockImplementation(() => ({
			set: (values: Record<string, unknown>) => {
				saves.push(values);
				return {
					where: () => ({ returning: async () => [{ ...row, ...values }] }),
				};
			},
		}));
		mocks.advance.mockRejectedValue(
			new Error("private-provider-token-and-output"),
		);
		const response = await request("/operation-fixture/advance", owner);
		expect(response.status).toBe(200);
		expect(saves[1]).toMatchObject({
			errorCode: "boat_provider_retryable",
			phase: "pending",
			leaseOwner: null,
			leaseUntil: null,
		});
		expect(await response.text()).not.toContain(
			"private-provider-token-and-output",
		);
	});
});

function readyFixture() {
	const row = fixture();
	row.phase = "ready";
	row.state = {
		...row.state,
		phase: "ready",
		sandboxId: "bx_builder",
		snapshotId: "snapshot-fixture",
	};
	return row;
}

describe("confirmed native software recipe activation", () => {
	test("requires actual provider snapshot pin and source before any policy write", async () => {
		const row = readyFixture();
		mocks.operation.mockResolvedValue(row);
		const api = {
			getNamedSnapshot: vi.fn().mockResolvedValue({
				snapshot: {
					status: "ready",
					snapshotId: "wrong",
					sourceSandboxId: "bx_builder",
				},
			}),
		};
		const response = await createBoatRecipeRoutes({
			api: api as never,
		}).request("/operation-fixture/activate", {
			method: "POST",
			headers: {
				Authorization: "Bearer platform-fixture-token",
				"Content-Type": "application/json",
			},
			body: JSON.stringify(owner),
		});
		expect(response.status).toBe(409);
		expect(mocks.transaction).not.toHaveBeenCalled();
	});
	test("selects only native isolated software under the shared policy lock, without attesting isolation", async () => {
		const row = readyFixture();
		mocks.operation.mockResolvedValue(row);
		const insert = vi.fn();
		const execute = vi.fn();
		mocks.transaction.mockImplementation(async (fn) =>
			fn({
				execute,
				query: {
					project: { findFirst: async () => ({ id: row.projectId }) },
					sandboxProjectPolicy: { findFirst: async () => undefined },
				},
				insert: () => ({
					values: (values: Record<string, unknown>) => {
						insert(values);
						return { returning: async () => [{ ...values, revision: 1 }] };
					},
				}),
			}),
		);
		const api = {
			getNamedSnapshot: vi.fn().mockResolvedValue({
				snapshot: {
					status: "ready",
					snapshotId: "snapshot-fixture",
					sourceSandboxId: "bx_builder",
				},
			}),
		};
		const response = await createBoatRecipeRoutes({
			api: api as never,
		}).request("/operation-fixture/activate", {
			method: "POST",
			headers: {
				Authorization: "Bearer platform-fixture-token",
				"Content-Type": "application/json",
			},
			body: JSON.stringify(owner),
		});
		expect(response.status).toBe(200);
		expect(insert).toHaveBeenCalledWith(
			expect.objectContaining({
				provider: "boat",
				sourceKind: "boat-setup",
				image: null,
				capabilityProfile: "isolated",
				disabledAt: null,
				templateSnapshotId: "snapshot-fixture",
				provenance: expect.objectContaining({ verifiedIsolation: false }),
			}),
		);
		expect(JSON.stringify(execute.mock.calls)).toContain(
			"sandbox-policy:project-fixture",
		);
		expect(await response.json()).toMatchObject({
			policy: { verifiedImageIsolation: false, revision: 1 },
		});
	});
	test("idempotent activation does not increment the current policy generation", async () => {
		const row = readyFixture();
		mocks.operation.mockResolvedValue(row);
		const recipe = row.recipe as unknown as Parameters<
			typeof boatRecipeProvenance
		>[0];
		const state = row.state as unknown as Parameters<
			typeof boatRecipeProvenance
		>[1];
		const provenance = boatRecipeProvenance(recipe, state);
		const existing = {
			organizationId: row.organizationId,
			provider: "boat",
			sourceKind: "boat-setup",
			image: null,
			capabilityProfile: "isolated",
			templateName: state.templateName,
			templateSnapshotId: state.snapshotId,
			provenance,
			disabledAt: null,
			revision: 7,
		};
		const update = vi.fn();
		const insert = vi.fn();
		mocks.transaction.mockImplementation(async (fn) =>
			fn({
				execute: vi.fn(),
				query: {
					project: { findFirst: async () => ({ id: row.projectId }) },
					sandboxProjectPolicy: { findFirst: async () => existing },
				},
				update,
				insert,
			}),
		);
		const api = {
			getNamedSnapshot: vi.fn().mockResolvedValue({
				snapshot: {
					status: "ready",
					snapshotId: "snapshot-fixture",
					sourceSandboxId: "bx_builder",
				},
			}),
		};
		const response = await createBoatRecipeRoutes({
			api: api as never,
		}).request("/operation-fixture/activate", {
			method: "POST",
			headers: {
				Authorization: "Bearer platform-fixture-token",
				"Content-Type": "application/json",
			},
			body: JSON.stringify(owner),
		});
		expect(response.status).toBe(200);
		expect(update).not.toHaveBeenCalled();
		expect(insert).not.toHaveBeenCalled();
		expect(await response.json()).toMatchObject({ policy: { revision: 7 } });
	});
});

async function activateBudgetFixture(
	executionLimits: unknown,
	previous: Record<string, unknown> = {},
) {
	const row = readyFixture();
	mocks.operation.mockResolvedValue(row);
	const recipe = row.recipe as unknown as Parameters<
		typeof boatRecipeProvenance
	>[0];
	const state = row.state as unknown as Parameters<
		typeof boatRecipeProvenance
	>[1];
	const provenance = {
		...boatRecipeProvenance(recipe, state),
		executionLimits,
		...previous,
	};
	const existing = {
		organizationId: row.organizationId,
		provider: "boat",
		sourceKind: "boat-setup",
		image: null,
		capabilityProfile: "isolated",
		templateName: state.templateName,
		templateSnapshotId: state.snapshotId,
		provenance,
		disabledAt: null,
		revision: 7,
	};
	const writes: Record<string, unknown>[] = [];
	mocks.transaction.mockImplementation(async (fn) =>
		fn({
			execute: vi.fn(),
			query: {
				project: { findFirst: async () => ({ id: row.projectId }) },
				sandboxProjectPolicy: { findFirst: async () => existing },
			},
			update: () => ({
				set: (values: Record<string, unknown>) => {
					writes.push(values);
					return {
						where: () => ({
							returning: async () => [{ ...existing, ...values }],
						}),
					};
				},
			}),
		}),
	);
	const api = {
		getNamedSnapshot: vi.fn().mockResolvedValue({
			snapshot: {
				status: "ready",
				snapshotId: "snapshot-fixture",
				sourceSandboxId: "bx_builder",
			},
		}),
	};
	const response = await createBoatRecipeRoutes({ api: api as never }).request(
		"/operation-fixture/activate",
		{
			method: "POST",
			headers: {
				Authorization: "Bearer platform-fixture-token",
				"Content-Type": "application/json",
			},
			body: JSON.stringify(owner),
		},
	);
	return { response, writes };
}

function nativeActivationBudgetTests() {
	test.each([
		undefined,
		{ machineType: "large", ttlSeconds: 600 },
		{ machineType: "small", ttlSeconds: 3601 },
		{ machineType: "small", ttlSeconds: 86400 },
		{ machineType: "small", ttlSeconds: "1800" },
		{ machineType: "large", ttlSeconds: 1800 },
		{ machineType: "default", ttlSeconds: 3601 },
	])(
		"explicit activation rebinds missing or invalid limits to the 600s default and increments generation %j",
		async (limits) => {
			const { response, writes } = await activateBudgetFixture(limits);
			expect(response.status).toBe(200);
			expect(writes).toHaveLength(1);
			expect(writes[0]).toMatchObject({
				revision: 8,
				provenance: {
					executionLimits: { machineType: "small", ttlSeconds: 600 },
					verifiedIsolation: false,
				},
			});
			expect(await response.json()).toMatchObject({
				policy: {
					revision: 8,
					executionLimits: { machineType: "small", ttlSeconds: 600 },
					verifiedImageIsolation: false,
				},
			});
		},
	);
	test.each([300, 1800, 3600])(
		"reactivating another recipe keeps the project's approved %is TTL",
		async (ttlSeconds) => {
			const { response, writes } = await activateBudgetFixture(
				{ machineType: "small", ttlSeconds },
				{ operationId: "previous-operation" },
			);
			expect(response.status).toBe(200);
			expect(writes).toHaveLength(1);
			expect(writes[0]).toMatchObject({
				revision: 8,
				provenance: {
					operationId: "operation-fixture",
					executionLimits: { machineType: "small", ttlSeconds },
				},
			});
		},
	);
	test("reactivating another recipe keeps the project's approved machine type and TTL", async () => {
		const { response, writes } = await activateBudgetFixture(
			{ machineType: "default", ttlSeconds: 1800 },
			{ operationId: "previous-operation" },
		);
		expect(response.status).toBe(200);
		expect(writes).toHaveLength(1);
		expect(writes[0]).toMatchObject({
			revision: 8,
			provenance: {
				operationId: "operation-fixture",
				executionLimits: { machineType: "default", ttlSeconds: 1800 },
			},
		});
		expect(await response.json()).toMatchObject({
			policy: {
				executionLimits: { machineType: "default", ttlSeconds: 1800 },
			},
		});
	});
	test("repeated activation with a bigger approved machine type stays idempotent", async () => {
		const { response, writes } = await activateBudgetFixture({
			machineType: "default",
			ttlSeconds: 600,
		});
		expect(response.status).toBe(200);
		expect(writes).toHaveLength(0);
	});
	test("repeated activation with a raised approved TTL stays idempotent", async () => {
		const { response, writes } = await activateBudgetFixture({
			machineType: "small",
			ttlSeconds: 1800,
		});
		expect(response.status).toBe(200);
		expect(writes).toHaveLength(0);
		expect(await response.json()).toMatchObject({
			policy: {
				revision: 7,
				executionLimits: { machineType: "small", ttlSeconds: 1800 },
			},
		});
	});
	test("matching approved limits make repeated activation idempotent", async () => {
		const { response, writes } = await activateBudgetFixture({
			machineType: "small",
			ttlSeconds: 600,
		});
		expect(response.status).toBe(200);
		expect(writes).toHaveLength(0);
		expect(await response.json()).toMatchObject({
			policy: {
				revision: 7,
				executionLimits: { machineType: "small", ttlSeconds: 600 },
				verifiedImageIsolation: false,
			},
		});
	});
}
describe("native activation execution budget", nativeActivationBudgetTests);

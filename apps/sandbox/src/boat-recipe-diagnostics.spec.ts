import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
	createBoatRecipeRoutes,
	recipeOperationView,
} from "./boat-recipe-routes.js";
import { planBoatSetupRecipe, sha256 } from "./boat-recipe.js";

import type { BoatApi } from "@boatdev/sdk";
import type * as DatabaseModule from "@meetploy/db";
import type { tables } from "@meetploy/db";

const mocks = vi.hoisted(() => ({
	project: vi.fn(),
	operation: vi.fn(),
	update: vi.fn(),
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
		},
	};
});

const owner = {
	organizationId: "org-fixture",
	projectId: "project-fixture",
	confirmation: "project-fixture",
};
function fixture(
	options: {
		detail?: unknown;
		cleanupFailures?: number;
		loseReceipt?: boolean;
		legacy?: boolean;
	} = {},
) {
	const setupScript = "printf approved";
	const recipe = {
		sourceKind: "boat-setup" as const,
		organizationId: owner.organizationId,
		projectId: owner.projectId,
		operationId: "operation-fixture",
		setupScript,
		sourceDigest: sha256(setupScript),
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
	let row = {
		id: recipe.operationId,
		organizationId: owner.organizationId,
		projectId: owner.projectId,
		idempotencyKey: "fixture-idempotency",
		recipeHash: planBoatSetupRecipe(recipe).recipeHash,
		sourceDigest: recipe.sourceDigest,
		recipe,
		state: {
			...planBoatSetupRecipe(recipe),
			phase: "setup",
			sandboxId: "bx_builder",
			artifactsUploaded: true,
		},
		phase: options.legacy ? "failed" : "setup",
		errorCode: options.legacy ? "boat_recipe_setup_failed" : null,
		leaseOwner: null,
		leaseUntil: null,
		expiresAt: new Date(Date.now() + 600_000),
		createdAt: new Date(),
		updatedAt: new Date(),
	} as unknown as typeof tables.sandboxRecipeOperation.$inferSelect;
	let cleanupFailures = options.cleanupFailures ?? 0;
	mocks.project.mockResolvedValue({ id: owner.projectId });
	mocks.operation.mockImplementation(async () => structuredClone(row));
	mocks.update.mockImplementation(() => ({
		set: (patch: Record<string, unknown>) => ({
			where: () => ({
				returning: async () => {
					if (patch.state && options.loseReceipt) {
						return [];
					}
					row = { ...row, ...patch } as typeof row;
					return [structuredClone(row)];
				},
			}),
		}),
	}));
	const api = {
		get: vi.fn(async () => ({
			sandbox: {
				state: "ready",
				holdsCreatorLogins: false,
				setupStatus: "failed",
				setupError: options.detail,
			},
		})),
		create: vi.fn(),
		deleteSandbox: vi.fn(async () => {
			if (cleanupFailures-- > 0) {
				throw new Error("private-provider-output-do-not-return");
			}
			return { operation: { id: "cleanup-fixture", status: "completed" } };
		}),
		getDeletionOperation: vi.fn(async () => ({
			operation: { status: "completed" },
		})),
	};
	const routes = createBoatRecipeRoutes({ api: api as unknown as BoatApi });
	const request = (action: "advance" | "cleanup") =>
		routes.request(`/operation-fixture/${action}`, {
			method: "POST",
			headers: {
				Authorization: "Bearer platform-fixture-token",
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				...owner,
				...(action === "cleanup" ? { cleanupConfirmation: "DELETE" } : {}),
			}),
		});
	return { row: () => structuredClone(row), api, request };
}

beforeEach(() => {
	vi.stubEnv("SANDBOX_AUTH_TOKEN", "platform-fixture-token");
	vi.stubEnv("SANDBOX_PROVIDER", "boat");
	vi.clearAllMocks();
});
afterEach(() => vi.unstubAllEnvs());

describe("immutable sanitized native setup failure receipts", () => {
	test("captures metadata from the same failed setup observation without another provider request", async () => {
		const f = fixture({
			detail: "exit code 73: private-provider-output-do-not-return",
		});
		const response = await f.request("advance");
		expect(response.status).toBe(200);
		const body = await response.json();
		expect(body.operation.primaryFailure).toMatchObject({
			version: 1,
			code: "boat_recipe_setup_failed",
			operationId: "operation-fixture",
			sourceDigest: sha256("printf approved"),
			phase: "setup",
			providerState: "ready",
			setupStatus: "failed",
			exitCode: null,
		});
		expect(
			Number.isFinite(Date.parse(body.operation.primaryFailure.observedAt)),
		).toBe(true);
		expect(f.row().state.primaryFailure).toEqual(body.operation.primaryFailure);
		expect(f.api.get).toHaveBeenCalledOnce();
		expect(f.api.create).not.toHaveBeenCalled();
		expect(JSON.stringify(body)).not.toContain("private-provider-output");
	});
	test.each([
		undefined,
		null,
		"",
		"exit code 99: token=private-fixture",
		{ exitCode: 7, stderr: "private-fixture" },
	])(
		"unstructured or missing provider detail remains unknown: %j",
		async (detail) => {
			const f = fixture({ detail });
			await f.request("advance");
			const view = recipeOperationView(f.row());
			expect(view).toMatchObject({
				primaryFailure: { exitCode: null, setupStatus: "failed" },
			});
			expect(JSON.stringify(view)).not.toContain("private-fixture");
			expect(JSON.stringify(f.row().state)).not.toContain("private-fixture");
		},
	);
	test("successful cleanup preserves the original failure instead of overwriting it with cancellation", async () => {
		const f = fixture();
		await f.request("advance");
		const original = structuredClone(f.row().state.primaryFailure);
		const response = await f.request("cleanup");
		expect(response.status).toBe(200);
		const body = await response.json();
		expect(body.operation.errorCode).toBe("boat_recipe_setup_failed");
		expect(body.operation.primaryFailure).toEqual(original);
		expect(body.operation.cleanupErrorCode).toBeNull();
		expect(body.operation.machineCleanup).toBe("completed");
		expect(f.api.get).toHaveBeenCalledOnce();
		expect(f.api.create).not.toHaveBeenCalled();
	});
	test("cleanup retry failures are separate and cannot replace the primary failure", async () => {
		const f = fixture({ cleanupFailures: 1 });
		await f.request("advance");
		const original = structuredClone(f.row().state.primaryFailure);
		const failed = await (await f.request("cleanup")).json();
		expect(failed.operation.errorCode).toBe("boat_recipe_setup_failed");
		expect(failed.operation.primaryFailure).toEqual(original);
		expect(failed.operation.cleanupErrorCode).toBe("boat_provider_retryable");
		const completed = await (await f.request("cleanup")).json();
		expect(completed.operation.errorCode).toBe("boat_recipe_setup_failed");
		expect(completed.operation.primaryFailure).toEqual(original);
		expect(completed.operation.cleanupErrorCode).toBeNull();
		expect(completed.operation.machineCleanup).toBe("completed");
		expect(JSON.stringify(completed)).not.toContain("private-provider-output");
	});
	test("legacy failures without a retained receipt stay explicitly unknown", async () => {
		const f = fixture({ legacy: true });
		const body = await (await f.request("cleanup")).json();
		expect(body.operation.errorCode).toBe("boat_recipe_setup_failed");
		expect(body.operation.primaryFailure).toBeNull();
		expect(f.api.get).not.toHaveBeenCalled();
	});
	test("lost failure-receipt persistence is not acknowledged or replayed", async () => {
		const f = fixture({ loseReceipt: true });
		const response = await f.request("advance");
		expect(response.status).toBe(409);
		expect(f.row().state.primaryFailure).toBeUndefined();
		expect(recipeOperationView(f.row())).toMatchObject({
			primaryFailure: null,
		});
		expect(f.api.get).toHaveBeenCalledOnce();
		expect(f.api.create).not.toHaveBeenCalled();
	});
	test("metadata projection cannot leak extra durable fields or accept a mismatched source", () => {
		const f = fixture();
		const row = f.row();
		const primaryFailure = {
			version: 1,
			code: "boat_recipe_setup_failed",
			operationId: row.id,
			sourceDigest: row.sourceDigest,
			phase: "setup",
			providerState: "ready",
			setupStatus: "failed",
			observedAt: new Date().toISOString(),
			exitCode: null,
		};
		row.state = {
			...row.state,
			primaryFailure: {
				...primaryFailure,
				stderr: "private-provider-output-do-not-return",
				rootVerified: true,
			},
		};
		const view = recipeOperationView(row);
		expect(view).toMatchObject({ primaryFailure });
		expect(JSON.stringify(view)).not.toContain("private-provider-output");
		expect(JSON.stringify(view)).not.toContain("rootVerified");
		row.state = {
			...row.state,
			primaryFailure: {
				...primaryFailure,
				sourceDigest: sha256("another source"),
			},
		};
		expect(recipeOperationView(row)).toMatchObject({ primaryFailure: null });
	});
});

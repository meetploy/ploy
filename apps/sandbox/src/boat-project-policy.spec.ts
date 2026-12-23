import { beforeEach, describe, expect, test, vi } from "vitest";

import { resolveNativeProjectLaunch } from "./boat-project-policy.js";
import {
	boatRecipeProvenance,
	planBoatSetupRecipe,
	sha256,
} from "./boat-recipe.js";
import { BoatRuntime } from "./boat-runtime.js";

import type { BoatApi } from "@boatdev/sdk";
import type { db, tables } from "@meetploy/db";
import type * as DatabaseModule from "@meetploy/db";
import type { SandboxRecord } from "@meetploy/sandbox-core";

const findOperation = vi.hoisted(() => vi.fn());
vi.mock("@meetploy/db", async (original) => ({
	...(await original<typeof DatabaseModule>()),
	db: { query: { sandboxRecipeOperation: { findFirst: findOperation } } },
}));

const scope = {
	organizationId: "org-fixture",
	projectId: "project-fixture",
	externalId: "task-fixture",
	bindingName: "fixture",
};
function fixture() {
	const recipe = {
		...scope,
		sourceKind: "boat-setup" as const,
		operationId: "operation-fixture",
		setupScript: "true",
		sourceDigest: sha256("true"),
		runtimeBundleDigest: sha256("runtime"),
		cliVersions: { fixture: "1.0.0" },
		artifacts: [
			{
				name: "runtime.mjs",
				sha256: sha256("runtime"),
				contentBase64: Buffer.from("runtime").toString("base64"),
			},
		],
		boatOrg: "personal",
	};
	const state = {
		...planBoatSetupRecipe(recipe),
		phase: "ready" as const,
		sandboxId: "bx_builder",
		snapshotId: "snapshot-fixture",
	};
	const provenance = boatRecipeProvenance(recipe, state);
	const policy = {
		projectId: scope.projectId,
		organizationId: scope.organizationId,
		provider: "boat",
		sourceKind: "boat-setup",
		image: null,
		templateName: state.templateName,
		templateSnapshotId: state.snapshotId,
		provenance,
		capabilityProfile: "isolated",
		revision: 7,
		disabledAt: null,
		createdAt: new Date(),
		updatedAt: new Date(),
	} satisfies typeof tables.sandboxProjectPolicy.$inferSelect;
	return { policy, operation: { id: recipe.operationId, recipe, state } };
}
beforeEach(() => {
	vi.clearAllMocks();
	findOperation.mockResolvedValue(fixture().operation);
});

describe("native project-owned recipe selection", () => {
	test("returns an honest non-OCI runtime label and project pin from a ready platform operation", async () => {
		const { policy } = fixture();
		expect(
			await resolveNativeProjectLaunch(scope, undefined, null, "boat", policy),
		).toEqual({
			image: "boat-template:snapshot-fixture",
			template: policy.templateName,
			templateSnapshotId: "snapshot-fixture",
			capabilityProfile: "isolated",
			machineType: "small",
			ttlSeconds: 600,
			launchPolicyKey: "db:project-fixture:7:boat:small:600",
		});
		expect(findOperation).toHaveBeenCalledWith({
			where: {
				id: "operation-fixture",
				organizationId: scope.organizationId,
				projectId: scope.projectId,
				phase: "ready",
			},
		});
	});
	test("uses the lifecycle transaction instead of opening another pool connection", async () => {
		const { policy, operation } = fixture();
		const query = vi.fn().mockResolvedValue(operation);
		const database = {
			query: { sandboxRecipeOperation: { findFirst: query } },
		} as unknown as Pick<typeof db, "query">;
		await resolveNativeProjectLaunch(
			scope,
			undefined,
			null,
			"boat",
			policy,
			database,
		);
		expect(query).toHaveBeenCalledOnce();
		expect(findOperation).not.toHaveBeenCalled();
	});
	test.each([
		{ disabledAt: new Date() },
		{ organizationId: "another-org" },
		{ provider: "docker" },
		{ sourceKind: "docker-image" },
		{ image: "oci@sha256:fake" },
		{ capabilityProfile: "task-supervisor" },
		{ capabilityProfile: "minimal-supervisor" },
		{ templateSnapshotId: "fake-snapshot" },
	])("rejects disabled/mismatched/unverified policy %j", async (change) => {
		await expect(
			resolveNativeProjectLaunch(scope, undefined, null, "boat", {
				...fixture().policy,
				...change,
			}),
		).rejects.toThrow();
	});
	test("does not accept arbitrary snapshot provenance without a stored operation", async () => {
		findOperation.mockResolvedValue(undefined);
		await expect(
			resolveNativeProjectLaunch(
				scope,
				undefined,
				null,
				"boat",
				fixture().policy,
			),
		).rejects.toThrow("missing or not ready");
	});
	test("cannot reuse an old sandbox policy generation", async () => {
		const existing = {
			status: "running",
			containerId: "bx_previous",
			image: "boat-template:snapshot-fixture",
			launchPolicyKey: "db:project-fixture:6",
		} as SandboxRecord;
		await expect(
			resolveNativeProjectLaunch(
				scope,
				undefined,
				existing,
				"boat",
				fixture().policy,
			),
		).rejects.toThrow("generation");
	});
	test.each([
		{ template: "global-default" },
		{ templateSnapshotId: "arbitrary" },
		{ aiToken: "broad-project-token" },
		{ capabilityProfile: "task-supervisor" as const },
		{ capabilityProfile: "minimal-supervisor" as const },
	])(
		"worker options cannot override the approved recipe %j",
		async (launch) => {
			await expect(
				resolveNativeProjectLaunch(
					scope,
					launch,
					null,
					"boat",
					fixture().policy,
				),
			).rejects.toThrow();
		},
	);
});

describe("approved native execution budget", () => {
	test("pins execution to the approved small machine and 600-second TTL", async () => {
		const resolved = await resolveNativeProjectLaunch(
			scope,
			undefined,
			null,
			"boat",
			fixture().policy,
		);
		expect(resolved).toMatchObject({ machineType: "small", ttlSeconds: 600 });
		expect(fixture().policy.provenance).toMatchObject({
			executionLimits: { machineType: "small", ttlSeconds: 600 },
			verifiedIsolation: false,
		});
	});
	test.each([
		undefined,
		null,
		{},
		{ machineType: "large", ttlSeconds: 600 },
		{ machineType: "small", ttlSeconds: 0 },
		{ machineType: "small", ttlSeconds: -1 },
		{ machineType: "small", ttlSeconds: 3601 },
		{ machineType: "small", ttlSeconds: 86400 },
		{ machineType: "small", ttlSeconds: 1.5 },
		{ machineType: "small", ttlSeconds: "600" },
	])(
		"rejects absent or invalid approved bounds %j",
		async (executionLimits) => {
			const policy = {
				...fixture().policy,
				provenance: { ...fixture().policy.provenance, executionLimits },
			} as typeof tables.sandboxProjectPolicy.$inferSelect;
			await expect(
				resolveNativeProjectLaunch(scope, undefined, null, "boat", policy),
			).rejects.toThrow("execution limits");
		},
	);
	test.each([
		{ machineType: "large" },
		{ machineType: "default" },
		{ machineType: "" },
		{ ttlSeconds: 601 },
		{ ttlSeconds: 86400 },
		{ ttlSeconds: 0 },
		{ ttlSeconds: -1 },
		{ ttlSeconds: 1.5 },
		{ ttlSeconds: Number.NaN },
		{ ttlSeconds: Number.POSITIVE_INFINITY },
	])("rejects requests outside the approved budget %j", async (launch) => {
		await expect(
			resolveNativeProjectLaunch(scope, launch, null, "boat", fixture().policy),
		).rejects.toThrow("execution limits");
	});
	test.each([1800, 3600])(
		"honours a project's raised approved TTL of %is only when explicitly requested",
		async (ttlSeconds) => {
			const policy = {
				...fixture().policy,
				provenance: {
					...fixture().policy.provenance,
					executionLimits: { machineType: "small", ttlSeconds },
				},
			};
			// Without an explicit TTL a launch/wake/resume gets the native default,
			// never the raised approved ceiling (ploy#789).
			for (const launch of [undefined, {}]) {
				expect(
					await resolveNativeProjectLaunch(scope, launch, null, "boat", policy),
				).toMatchObject({
					machineType: "small",
					ttlSeconds: 600,
					launchPolicyKey: `db:project-fixture:7:boat:small:${ttlSeconds}`,
				});
			}
			// An explicit TTL at the approved ceiling is honoured as is.
			expect(
				await resolveNativeProjectLaunch(
					scope,
					{ ttlSeconds },
					null,
					"boat",
					policy,
				),
			).toMatchObject({
				machineType: "small",
				ttlSeconds,
				launchPolicyKey: `db:project-fixture:7:boat:small:${ttlSeconds}`,
			});
			// So is an explicit TTL below it but above the native default.
			expect(
				await resolveNativeProjectLaunch(
					scope,
					{ ttlSeconds: ttlSeconds - 1 },
					null,
					"boat",
					policy,
				),
			).toMatchObject({ ttlSeconds: ttlSeconds - 1 });
			expect(
				await resolveNativeProjectLaunch(
					scope,
					{ ttlSeconds: 600 },
					null,
					"boat",
					policy,
				),
			).toMatchObject({ ttlSeconds: 600 });
			await expect(
				resolveNativeProjectLaunch(
					scope,
					{ ttlSeconds: ttlSeconds + 1 },
					null,
					"boat",
					policy,
				),
			).rejects.toThrow("execution limits");
		},
	);
	test("allows a shorter caller TTL without losing the explicit machine bound", async () => {
		const resolved = await resolveNativeProjectLaunch(
			scope,
			{ ttlSeconds: 120 },
			null,
			"boat",
			fixture().policy,
		);
		expect(resolved).toMatchObject({ machineType: "small", ttlSeconds: 120 });
	});
	test("binds approved limits into the policy generation even if revision was not updated", async () => {
		const initial = await resolveNativeProjectLaunch(
			scope,
			undefined,
			null,
			"boat",
			fixture().policy,
		);
		const policy = {
			...fixture().policy,
			provenance: {
				...fixture().policy.provenance,
				executionLimits: { machineType: "small", ttlSeconds: 300 },
			},
		};
		const restricted = await resolveNativeProjectLaunch(
			scope,
			undefined,
			null,
			"boat",
			policy,
		);
		expect(restricted).toMatchObject({ machineType: "small", ttlSeconds: 300 });
		expect(restricted.launchPolicyKey).not.toBe(initial.launchPolicyKey);
		const existing = {
			status: "running",
			containerId: "bx_previous",
			image: initial.image,
			launchPolicyKey: initial.launchPolicyKey,
		} as SandboxRecord;
		await expect(
			resolveNativeProjectLaunch(scope, undefined, existing, "boat", policy),
		).rejects.toThrow("generation");
	});
});

function approvedPolicy(executionLimits: Record<string, unknown>) {
	const { policy } = fixture();
	return {
		...policy,
		provenance: { ...policy.provenance, executionLimits },
	} as typeof tables.sandboxProjectPolicy.$inferSelect;
}

describe("approved native machine type", () => {
	const policy = approvedPolicy({ machineType: "default", ttlSeconds: 1800 });

	test.each([undefined, {}, { machineType: "default" }])(
		"every launch %j runs on the approved type and records it in the policy key",
		async (launch) => {
			expect(
				await resolveNativeProjectLaunch(scope, launch, null, "boat", policy),
			).toMatchObject({
				machineType: "default",
				ttlSeconds: 600,
				launchPolicyKey: "db:project-fixture:7:boat:default:1800",
			});
		},
	);
	test("1800 s on the approved bigger type is honoured when requested", async () => {
		expect(
			await resolveNativeProjectLaunch(
				scope,
				{ ttlSeconds: 1800 },
				null,
				"boat",
				policy,
			),
		).toMatchObject({ machineType: "default", ttlSeconds: 1800 });
	});
	test.each(["small", "large", "xlarge", ""])(
		"a launch cannot ask for %j instead of the approved type",
		async (machineType) => {
			await expect(
				resolveNativeProjectLaunch(
					scope,
					{ machineType },
					null,
					"boat",
					policy,
				),
			).rejects.toThrow("execution limits");
		},
	);
	test.each(["large", "xlarge", "", null])(
		"a stored type outside the allow-list fails closed: %j",
		async (machineType) => {
			await expect(
				resolveNativeProjectLaunch(
					scope,
					undefined,
					null,
					"boat",
					approvedPolicy({ machineType, ttlSeconds: 600 }),
				),
			).rejects.toThrow("execution limits are missing or invalid");
		},
	);
	test("a machine-type change is its own policy generation even without a revision bump", async () => {
		const existing = {
			status: "running",
			containerId: "bx_previous",
			image: "boat-template:snapshot-fixture",
			launchPolicyKey: "db:project-fixture:7:boat:small:1800",
		} as SandboxRecord;
		await expect(
			resolveNativeProjectLaunch(scope, undefined, existing, "boat", policy),
		).rejects.toThrow("generation");
	});
	test.each(["create", "resume"] as const)(
		"%s sends the approved type explicitly, whatever the global default or snapshot type",
		async (operation) => {
			const selected = await resolveNativeProjectLaunch(
				scope,
				{ ttlSeconds: 1800 },
				null,
				"boat",
				policy,
			);
			const archived = {
				sandbox: { state: "archived", snapshotAvailable: true },
			};
			const get = vi.fn().mockResolvedValue({ sandbox: { state: "ready" } });
			if (operation === "resume") {
				get.mockResolvedValueOnce(archived).mockResolvedValueOnce(archived);
			}
			const api = {
				getNamedSnapshot: vi.fn().mockResolvedValue({
					snapshot: { status: "ready", snapshotId: "snapshot-fixture" },
				}),
				create: vi.fn().mockResolvedValue({
					sandbox: { id: "bx_fixture", type: "default" },
				}),
				resume: vi.fn().mockResolvedValue({}),
				get,
				update: vi.fn().mockResolvedValue({}),
			};
			const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
			const runtime = new BoatRuntime({
				api: api as unknown as BoatApi,
				machineType: "small",
				logger,
			});
			await runtime.launch({
				...selected,
				reserveCreation: async () => "fixture-persisted-create-key",
				onAllocated: async () => undefined,
				id: "sandbox-fixture",
				projectId: scope.projectId,
				image: selected.image!,
				volumeName: "",
				env: {},
				...(operation === "resume" ? { previousHandle: "bx_previous" } : {}),
			});
			const bounds = expect.objectContaining({
				type: "default",
				ttlSeconds: 1800,
				noEnv: true,
			});
			if (operation === "create") {
				expect(api.create).toHaveBeenCalledWith(
					expect.objectContaining({ createSandboxRequest: bounds }),
				);
				expect(api.resume).not.toHaveBeenCalled();
				expect(logger.info).toHaveBeenCalledWith(
					"Boat sandbox launched",
					expect.objectContaining({ machineType: "default" }),
				);
			} else {
				expect(api.resume).toHaveBeenCalledExactlyOnceWith({
					sandboxId: "bx_previous",
					resumeRequest: bounds,
				});
				expect(api.create).not.toHaveBeenCalled();
			}
		},
	);
});

test("the launch log records the size Boat allocated, not the requested one", async () => {
	const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
	const runtime = new BoatRuntime({
		api: {
			create: vi
				.fn()
				.mockResolvedValue({ sandbox: { id: "bx_fixture", type: "large" } }),
			get: vi.fn().mockResolvedValue({ sandbox: { state: "ready" } }),
			update: vi.fn().mockResolvedValue({}),
		} as unknown as BoatApi,
		machineType: "small",
		logger,
	});
	await runtime.launch({
		reserveCreation: async () => "fixture-persisted-create-key",
		onAllocated: async () => undefined,
		id: "sandbox-fixture",
		projectId: scope.projectId,
		image: "",
		volumeName: "",
		env: {},
	});
	expect(logger.info).toHaveBeenCalledWith(
		"Boat sandbox launched",
		expect.objectContaining({ machineType: "large" }),
	);
});

test("explicit resolver bounds defeat a longer global runtime default", async () => {
	const selected = await resolveNativeProjectLaunch(
		scope,
		undefined,
		null,
		"boat",
		fixture().policy,
	);
	const globalTtlSeconds = 86400;
	expect(selected.ttlSeconds ?? globalTtlSeconds).toBe(600);
	expect(selected.machineType ?? "large").toBe("small");
});

test("the Boat SDK receives bounded native fields despite larger global defaults", async () => {
	const selected = await resolveNativeProjectLaunch(
		scope,
		undefined,
		null,
		"boat",
		fixture().policy,
	);
	const api = {
		getNamedSnapshot: vi.fn().mockResolvedValue({
			snapshot: { status: "ready", snapshotId: "snapshot-fixture" },
		}),
		create: vi.fn().mockResolvedValue({ sandbox: { id: "bx_fixture" } }),
		get: vi.fn().mockResolvedValue({ sandbox: { state: "ready" } }),
		update: vi.fn().mockResolvedValue({}),
	};
	const runtime = new BoatRuntime({
		api: api as unknown as BoatApi,
		ttlSeconds: 86400,
		machineType: "large",
		template: "global-default",
		templateSnapshotId: "global-snapshot",
	});
	await runtime.launch({
		...selected,
		reserveCreation: async () => "fixture-persisted-create-key",
		onAllocated: async () => undefined,
		id: "sandbox-fixture",
		projectId: scope.projectId,
		image: selected.image!,
		volumeName: "",
		env: {},
	});
	expect(api.create).toHaveBeenCalledWith(
		expect.objectContaining({
			createSandboxRequest: expect.objectContaining({
				type: "small",
				ttlSeconds: 600,
				from: fixture().policy.templateName,
				noEnv: true,
			}),
		}),
	);
});

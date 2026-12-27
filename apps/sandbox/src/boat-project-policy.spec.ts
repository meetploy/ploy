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
import type { SandboxLaunchOptions } from "@meetploy/shared";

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
	/** A machine from revision 5, when the project had another image. */
	const EARLIER_KEY = "db:project-fixture:5:boat:small:1800";
	const earlier = {
		status: "running",
		containerId: "bx_previous",
		organizationId: scope.organizationId,
		projectId: scope.projectId,
		image: "boat-template:snapshot-earlier",
		launchPolicyKey: EARLIER_KEY,
		creationAttempt: {
			version: 1,
			key: "creation",
			requestHash: sha256("request"),
			createdAt: 1,
			provider: "boat",
			binding: { snapshotId: "snapshot-earlier", profile: "isolated" },
			policyKey: EARLIER_KEY,
			allocatedHandle: "bx_previous",
		},
	} as SandboxRecord;

	test("a sandbox of an earlier policy generation goes on as what it is", async () => {
		const launch = { ttlSeconds: 120, envVars: { A: "1" } };
		expect(
			await resolveNativeProjectLaunch(
				scope,
				launch,
				earlier,
				"boat",
				fixture().policy,
			),
		).toEqual({
			...launch,
			image: "boat-template:snapshot-earlier",
			template: undefined,
			templateSnapshotId: undefined,
			capabilityProfile: "isolated",
			launchPolicyKey: EARLIER_KEY,
			resumeOnly: true,
		});
	});
	test.each([
		"db:project-fixture:6",
		"db:another-project:6:boat:small:600",
		"env:image:isolated",
	])("cannot reuse a sandbox of a foreign policy (%s)", async (key) => {
		await expect(
			resolveNativeProjectLaunch(
				scope,
				undefined,
				{
					...earlier,
					launchPolicyKey: key,
					creationAttempt: { ...earlier.creationAttempt!, policyKey: key },
				},
				"boat",
				fixture().policy,
			),
		).rejects.toThrow("generation");
	});
	test.each([
		{ organizationId: "another-org" },
		{ projectId: "another-project" },
	])("cannot reuse an earlier sandbox of %j", async (owner) => {
		await expect(
			resolveNativeProjectLaunch(
				scope,
				undefined,
				{ ...earlier, ...owner },
				"boat",
				fixture().policy,
			),
		).rejects.toThrow("generation");
	});
	test.each([
		{ image: "boat-template:snapshot-fixture" },
		{ template: fixture().policy.templateName },
		{ templateSnapshotId: "snapshot-fixture" },
		{ aiToken: "broad-project-token" },
		{ capabilityProfile: "task-supervisor" as const },
	])("refuses %j for a sandbox of an earlier generation", async (launch) => {
		await expect(
			resolveNativeProjectLaunch(
				scope,
				launch,
				earlier,
				"boat",
				fixture().policy,
			),
		).rejects.toThrow();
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
		{ machineType: "small", ttlSeconds: 10801 },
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
		{ machineType: "xlarge" },
		{ machineType: "" },
		{ machineType: 4 },
		{ machineType: null },
		{ machineType: ["large"] },
		{ ttlSeconds: 601 },
		{ ttlSeconds: 86400 },
		{ ttlSeconds: 0 },
		{ ttlSeconds: -1 },
		{ ttlSeconds: 1.5 },
		{ ttlSeconds: Number.NaN },
		{ ttlSeconds: Number.POSITIVE_INFINITY },
	])("rejects requests outside the approved budget %j", async (launch) => {
		await expect(
			resolveNativeProjectLaunch(
				scope,
				launch as SandboxLaunchOptions,
				null,
				"boat",
				fixture().policy,
			),
		).rejects.toThrow("execution limits");
	});
	test.each(["small", "default", "large"])(
		"a launch and a resume get the size they ask for (%s) under the same key",
		async (machineType) => {
			const { policy } = fixture();
			const stopped = {
				status: "sleeping",
				containerId: "bx_previous",
				image: "boat-template:snapshot-fixture",
				launchPolicyKey: "db:project-fixture:7:boat:small:600",
			} as SandboxRecord;
			for (const existing of [null, stopped]) {
				expect(
					await resolveNativeProjectLaunch(
						scope,
						{ machineType },
						existing,
						"boat",
						policy,
					),
				).toMatchObject({
					machineType,
					ttlSeconds: 600,
					launchPolicyKey: "db:project-fixture:7:boat:small:600",
				});
			}
		},
	);
	test.each([1800, 3600, 3601, 10800])(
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
	test.each([600, 1800, 3600])(
		"a project approved for %is gets no more time from a higher ceiling",
		async (approved) => {
			const policy = {
				...fixture().policy,
				provenance: {
					...fixture().policy.provenance,
					executionLimits: { machineType: "small", ttlSeconds: approved },
				},
			};
			expect(
				await resolveNativeProjectLaunch(
					scope,
					undefined,
					null,
					"boat",
					policy,
				),
			).toMatchObject({
				ttlSeconds: 600,
				launchPolicyKey: `db:project-fixture:7:boat:small:${approved}`,
			});
			for (const ttlSeconds of [approved + 1, 9120, 10800]) {
				await expect(
					resolveNativeProjectLaunch(
						scope,
						{ ttlSeconds },
						null,
						"boat",
						policy,
					),
				).rejects.toThrow("execution limits");
			}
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
		expect.any(Function),
	);
});

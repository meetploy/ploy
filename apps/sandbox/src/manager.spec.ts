import { afterAll, describe, expect, test, vi } from "vitest";

import { db } from "@meetploy/db";

import {
	buildContainerEnv,
	manager,
	refreshAiTokens,
	resolveConfiguredProjectLaunch,
} from "./manager.js";

const { findProjects, findSandboxes, listedOrganizations } = vi.hoisted(() => {
	vi.stubEnv("SANDBOX_PROVIDER", "boat");
	vi.stubEnv("BOAT_API_KEY", "synthetic-test-key");
	vi.stubEnv("SANDBOX_AI_URL", "");
	return {
		findProjects: vi.fn(() => Promise.resolve({ ai: false })),
		findSandboxes: vi.fn(),
		listedOrganizations: vi.fn(async () => ["listed"]),
	};
});

vi.mock("@meetploy/db", () => ({
	db: {
		query: {
			project: { findFirst: findProjects },
			sandbox: { findMany: findSandboxes },
			sandboxProjectPolicy: { findFirst: vi.fn(async () => undefined) },
		},
	},
	getSandboxMachineTypeOrganizations: listedOrganizations,
	tables: {},
	SandboxStatus: {},
}));

afterAll(() => vi.unstubAllEnvs());

describe("hosted sandbox launch environment", () => {
	test("overrides stock build tools after shell startup without publishing credentials", async () => {
		const prep = await buildContainerEnv(
			{
				organizationId: "org",
				projectId: "project",
				externalId: "ploy-build:project:branch",
				bindingName: "__ploy_build",
			},
			{ envVars: { DATABASE_URL: "synthetic-secret" } },
			null,
		);
		expect(prep.env).toEqual({});
		expect(prep.privateEnv).toMatchObject({
			HOME: "/home/user",
			ASDF_DATA_DIR: "/home/user/.asdf",
			PATH: "/home/user/.asdf/bin:/home/user/.asdf/shims:/usr/local/bin:/usr/bin:/bin",
			npm_config_store_dir: "/home/user/.local/share/pnpm/store",
		});
		expect(prep.privateEnv).toMatchObject({ DATABASE_URL: "synthetic-secret" });
		expect(prep.privateEnvOverrides).toEqual([
			"HOME",
			"ASDF_DATA_DIR",
			"PATH",
			"npm_config_store_dir",
		]);
		expect(prep.secretEnv).toEqual({});
	});
	test("keeps customer credentials out of the provider launch configuration", async () => {
		const scope = {
			organizationId: "org",
			projectId: "project",
			externalId: "sandbox",
			bindingName: "Sandbox",
		};
		const prep = await buildContainerEnv(
			scope,
			{
				envVars: {
					DATABASE_URL: "postgres://user:synthetic-secret@example.test/db",
				},
				aiUrl: "https://gateway.example.test/ai",
				aiToken: "synthetic-ai-token",
			},
			null,
		);
		expect(prep.env).toEqual({});
		expect(prep.privateEnv).toMatchObject({
			DATABASE_URL: "postgres://user:synthetic-secret@example.test/db",
			PLOY_PROJECT_ID: "project",
			OPENAI_BASE_URL: "https://gateway.example.test/ai/v1",
		});
		expect(prep.secretEnv).toMatchObject({
			PLOY_AI_TOKEN: "synthetic-ai-token",
		});
	});
});

test("build sandboxes ignore even explicitly supplied platform AI credentials", async () => {
	const prep = await buildContainerEnv(
		{
			organizationId: "org",
			projectId: "project",
			externalId: "ploy-build:project:branch",
			bindingName: "__ploy_build",
		},
		{ aiUrl: "https://gateway.example.test/ai", aiToken: "synthetic-ai-token" },
		null,
	);
	expect(prep.secretEnv).toEqual({});
	expect(prep.privateEnv).not.toHaveProperty("OPENAI_BASE_URL");
	expect(prep.privateEnv).not.toHaveProperty("PLOY_AI_TOKEN");
});

test("does not mint build credentials during refresh after a control-plane restart", async () => {
	vi.stubEnv("SANDBOX_AI_URL", "https://gateway.example.test/ai");
	findProjects.mockClear();
	findSandboxes.mockResolvedValue([
		{
			externalId: "ploy-build:project:branch",
			projectId: "project",
			containerId: "build-runtime",
		},
	]);
	expect(await refreshAiTokens()).toBe(0);
	expect(findProjects).not.toHaveBeenCalled();
});

function approvedProjectCredentialTests() {
	test("approved project images receive no broad platform AI launch credential", async () => {
		vi.stubEnv(
			"SANDBOX_PROJECT_POLICIES",
			JSON.stringify({
				project: {
					organizationId: "org",
					image: `ghcr.io/example/runtime@sha256:${"a".repeat(64)}`,
				},
			}),
		);
		try {
			const prep = await buildContainerEnv(
				{
					organizationId: "org",
					projectId: "project",
					bindingName: "Sandbox",
					externalId: "task",
				},
				{
					aiUrl: "https://gateway.example.test/ai",
					aiToken: "synthetic-broad-token",
				},
				null,
			);
			expect(prep.secretEnv).toEqual({});
			expect(prep.privateEnv).not.toHaveProperty("OPENAI_BASE_URL");
			expect(prep.privateEnv).not.toHaveProperty("PLOY_AI_TOKEN");
		} finally {
			vi.stubEnv("SANDBOX_PROJECT_POLICIES", "");
		}
	});
	test("approved project images never acquire a project-wide token during periodic refresh", async () => {
		vi.stubEnv(
			"SANDBOX_PROJECT_POLICIES",
			JSON.stringify({
				project: {
					organizationId: "org",
					image: `ghcr.io/example/runtime@sha256:${"a".repeat(64)}`,
				},
			}),
		);
		vi.stubEnv("SANDBOX_AI_URL", "https://gateway.example.test/ai");
		findProjects.mockClear();
		findSandboxes.mockResolvedValue([
			{
				organizationId: "org",
				projectId: "project",
				externalId: "task",
				containerId: "task-runtime",
			},
		]);
		try {
			expect(await refreshAiTokens()).toBe(0);
			expect(findProjects).not.toHaveBeenCalled();
		} finally {
			vi.stubEnv("SANDBOX_PROJECT_POLICIES", "");
		}
	});
}

describe(
	"approved sandbox delegated AI boundary",
	approvedProjectCredentialTests,
);

async function rejectNativeEnvironmentConflict() {
	vi.stubEnv(
		"SANDBOX_PROJECT_POLICIES",
		JSON.stringify({
			project: {
				organizationId: "org",
				image: `ghcr.io/example/runtime@sha256:${"a".repeat(64)}`,
			},
		}),
	);
	const policy = vi
		.spyOn(db.query.sandboxProjectPolicy, "findFirst")
		.mockResolvedValue({
			projectId: "project",
			organizationId: "org",
			provider: "boat",
			sourceKind: "boat-setup",
			image: null,
			templateName: "native",
			templateSnapshotId: "pin",
			provenance: {},
			capabilityProfile: "isolated",
			revision: 1,
			disabledAt: null,
			createdAt: new Date(),
			updatedAt: new Date(),
		});
	try {
		await expect(
			resolveConfiguredProjectLaunch(
				{
					organizationId: "org",
					projectId: "project",
					externalId: "task",
					bindingName: "Sandbox",
				},
				undefined,
				null,
			),
		).rejects.toThrow("conflicts with the operator environment");
	} finally {
		policy.mockRestore();
		vi.stubEnv("SANDBOX_PROJECT_POLICIES", "");
	}
}

test(
	"native project recipe cannot bypass an operator environment policy",
	rejectNativeEnvironmentConflict,
);

test("the service asks the platform's list whether an organization may choose a machine size", async () => {
	const scope = {
		organizationId: "listed",
		projectId: "project",
		externalId: "task",
		bindingName: "Sandbox",
	};
	expect(manager.launchMachineType).toBe(true);
	expect(await manager.allowsMachineTypes(scope)).toBe(true);
	expect(
		await manager.allowsMachineTypes({ ...scope, organizationId: "other" }),
	).toBe(false);
});

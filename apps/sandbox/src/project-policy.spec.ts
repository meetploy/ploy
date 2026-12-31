import { describe, expect, test } from "vitest";

import {
	projectSandboxPolicy,
	resolveProjectLaunch,
} from "./project-policy.js";

import type { SandboxRecord } from "@meetploy/sandbox-core";

const scope = {
	organizationId: "org",
	projectId: "project",
	bindingName: "Sandbox",
	externalId: "task",
};
const image = `ghcr.io/example/approved-runtime@sha256:${"a".repeat(64)}`;
const config = JSON.stringify({ project: { organizationId: "org", image } });
const record = (existingImage: string): SandboxRecord => ({
	id: "record",
	externalId: "task",
	containerId: "container",
	image: existingImage,
	status: "running",
	volumeName: "volume",
	lastActiveAt: new Date(),
});

function projectPolicyTests() {
	const expected = {
		image,
		capabilityProfile: "isolated",
		launchPolicyKey: `env:${image}:isolated`,
	};
	test("platform-reserved builds keep the platform recipe", () => {
		const launch = {
			image: "ploy-build-runtime",
			template: "ploy-build",
			templateSnapshotId: "snapshot-pin",
		};
		expect(
			resolveProjectLaunch(
				{ ...scope, externalId: "ploy-build:project:branch" },
				launch,
				record("ploy-build-runtime"),
				"boat",
				config,
			),
		).toBe(launch);
	});
	test("pins only the approved project image and hardening profile", () => {
		expect(
			resolveProjectLaunch(
				scope,
				{ envVars: { TASK: "one" } },
				null,
				"docker",
				config,
			),
		).toEqual({ ...expected, envVars: { TASK: "one" } });
		expect(
			resolveProjectLaunch(
				{ ...scope, projectId: "other" },
				undefined,
				null,
				"docker",
				config,
			),
		).toBeUndefined();
	});
	test("unconfigured projects preserve legacy launch options", () => {
		const launch = {
			image: "legacy:latest",
			aiToken: "synthetic",
			template: "legacy",
		};
		expect(resolveProjectLaunch(scope, launch, null, "boat", "")).toBe(launch);
	});
	test("worker binding spoofing cannot select a recipe", () => {
		for (const bindingName of ["Sandbox", "AdminSandbox", "../../other", ""]) {
			expect(
				resolveProjectLaunch(
					{ ...scope, bindingName },
					undefined,
					null,
					"docker",
					config,
				),
			).toEqual(expected);
		}
	});
	test("organization ownership drift fails closed", () => {
		expect(() =>
			resolveProjectLaunch(
				{ ...scope, organizationId: "other" },
				undefined,
				null,
				"docker",
				config,
			),
		).toThrow("organization ownership");
	});
	test("unsupported providers never fall back to stock", () => {
		expect(() =>
			resolveProjectLaunch(scope, undefined, null, "boat", config),
		).toThrow("cannot run");
	});
	test.each([
		{ image: "attacker:latest" },
		{ template: "attacker" },
		{ templateSnapshotId: "attacker" },
		{ aiToken: "broad-token" },
		{ aiUrl: "https://gateway.test/ai" },
		{ capabilityProfile: "task-supervisor" as const },
		{ capabilityProfile: "minimal-supervisor" as const },
	])("rejects conflicting privileged fields %j", (launch) => {
		expect(() =>
			resolveProjectLaunch(scope, launch, null, "docker", config),
		).toThrow();
	});
	test("existing image mismatch is never silently reused", () => {
		expect(() =>
			resolveProjectLaunch(
				scope,
				undefined,
				record("legacy:latest"),
				"docker",
				config,
			),
		).toThrow("Existing sandbox image");
		expect(
			resolveProjectLaunch(scope, undefined, record(image), "docker", config),
		).toEqual(expected);
		expect(
			resolveProjectLaunch(
				scope,
				undefined,
				{ ...record("old"), status: "destroyed" },
				"docker",
				config,
			),
		).toEqual(expected);
	});
	test.each([
		"runtime:latest",
		"runtime",
		`runtime@sha256:${"a".repeat(63)}`,
		`runtime@sha256:${"A".repeat(64)}`,
		"https://registry.test/runtime@sha256:bad",
	])("rejects mutable/invalid image %s", (image) => {
		expect(() =>
			projectSandboxPolicy(
				scope,
				JSON.stringify({ project: { organizationId: "org", image } }),
			),
		).toThrow();
	});
	test.each([
		"null",
		"[]",
		'{"project":{"image":"runtime:latest"}}',
		JSON.stringify({
			project: { organizationId: "org", image, keepAlive: true },
		}),
		"{}".repeat(40000),
	])("rejects malformed operator config", (config) => {
		expect(() => projectSandboxPolicy(scope, config)).toThrow();
	});
	test("stored policy binds generation and refuses disabled fallback", () => {
		const stored = {
			organizationId: "org",
			image,
			capabilityProfile: "task-supervisor" as const,
			revision: 2,
		};
		expect(
			resolveProjectLaunch(scope, undefined, null, "docker", "", stored),
		).toMatchObject({
			image,
			capabilityProfile: "task-supervisor",
			launchPolicyKey: "db:project:2",
		});
		expect(() =>
			resolveProjectLaunch(
				scope,
				undefined,
				record(image),
				"docker",
				"",
				stored,
			),
		).toThrow("generation");
		expect(
			resolveProjectLaunch(
				scope,
				undefined,
				{ ...record(image), launchPolicyKey: "db:project:2" },
				"docker",
				"",
				stored,
			),
		).toMatchObject({ launchPolicyKey: "db:project:2" });
		expect(() =>
			resolveProjectLaunch(scope, undefined, null, "docker", "", {
				...stored,
				disabledAt: new Date(),
			}),
		).toThrow("disabled");
	});
	test("stored policies cannot bypass explicit environment policy", () => {
		expect(() =>
			resolveProjectLaunch(scope, undefined, null, "docker", config, {
				organizationId: "org",
				image,
				capabilityProfile: "task-supervisor",
				revision: 1,
			}),
		).toThrow("conflicts");
	});
	test("minimal supervisor policy pins the hardened profile and a fresh generation", () => {
		const config = JSON.stringify({
			project: {
				organizationId: "org",
				image,
				capabilityProfile: "minimal-supervisor",
			},
		});
		expect(projectSandboxPolicy(scope, config)).toEqual({
			organizationId: "org",
			image,
			capabilityProfile: "minimal-supervisor",
		});
		expect(
			resolveProjectLaunch(scope, undefined, null, "docker", config),
		).toEqual({
			image,
			capabilityProfile: "minimal-supervisor",
			launchPolicyKey: `env:${image}:minimal-supervisor`,
		});
		// A sandbox created under another generation/profile is never adopted.
		expect(() =>
			resolveProjectLaunch(scope, undefined, record(image), "docker", config),
		).toThrow("generation");
		expect(() =>
			resolveProjectLaunch(scope, undefined, null, "boat", config),
		).toThrow("cannot run");
		expect(() =>
			projectSandboxPolicy(
				scope,
				JSON.stringify({
					project: { organizationId: "org", image, capabilityProfile: "KILL" },
				}),
			),
		).toThrow();
	});
	test("a broken operator configuration is not a policy refusal", () => {
		const refusal = { code: "sandbox_project_policy" };
		const failure = (value: string) => {
			try {
				resolveProjectLaunch(scope, undefined, null, "boat", value);
			} catch (error) {
				return error;
			}
			return undefined;
		};
		expect(failure(config)).toMatchObject(refusal);
		expect(failure("[]")).toBeInstanceOf(Error);
		expect(failure("[]")).not.toMatchObject(refusal);
	});
	test("unknown supervisor capabilities cannot reuse an old environment sandbox", () => {
		const config = JSON.stringify({
			project: {
				organizationId: "org",
				image,
				capabilityProfile: "task-supervisor",
			},
		});
		expect(() =>
			resolveProjectLaunch(scope, undefined, record(image), "docker", config),
		).toThrow("generation");
		expect(
			resolveProjectLaunch(scope, undefined, null, "docker", config),
		).toMatchObject({ capabilityProfile: "task-supervisor" });
	});
}

describe("operator-approved project sandbox images", projectPolicyTests);

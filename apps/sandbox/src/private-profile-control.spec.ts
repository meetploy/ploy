import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { createPrivateProfileControlRoutes } from "./private-profile-routes.js";
import { createPrivateProfileExecution } from "./private-profile-runtime.js";

import type { SandboxRuntime } from "@meetploy/sandbox-core";

const mocks = vi.hoisted(() => ({
	project: vi.fn(),
	policy: vi.fn(),
	evidence: vi.fn(),
}));
vi.mock("@meetploy/db", async (original) => ({
	...(await original<Record<string, unknown>>()),
	db: {
		query: {
			project: { findFirst: mocks.project },
			sandboxProjectPolicy: { findFirst: mocks.policy },
			privateProfileProtectionEvidence: { findMany: mocks.evidence },
		},
	},
}));
beforeEach(() => {
	vi.stubEnv("SANDBOX_AUTH_TOKEN", "private-control-fixture");
	mocks.project.mockResolvedValue({ id: "project" });
	mocks.policy.mockResolvedValue({
		templateSnapshotId: "snapshot",
		organizationId: "org",
	});
	mocks.evidence.mockResolvedValue([]);
});
afterEach(() => vi.unstubAllEnvs());
function controlTests() {
	test("private resource ingress rejects missing/scoped agent credentials before consuming a profile", async () => {
		const provision = vi.fn();
		const execution = { service: { provision } } as unknown as ReturnType<
			typeof createPrivateProfileExecution
		>;
		const app = createPrivateProfileControlRoutes(execution);
		for (const token of [undefined, "sandbox-signed-token", "other-control"]) {
			const result = await app.request("http://local/operation", {
				method: "POST",
				headers: {
					"content-type": "application/json",
					...(token ? { Authorization: "Bearer " + token } : {}),
				},
				body: JSON.stringify({
					action: "provision",
					scope: { projectId: "project", organizationId: "org" },
					input: {
						files: [{ name: "auth.json", contentBase64: "dummy-private" }],
					},
				}),
			});
			expect(result.status).toBe(401);
			expect(await result.text()).not.toContain("dummy-private");
		}
		expect(provision).not.toHaveBeenCalled();
	});
	test("private platform token admits only the pinned project organization", async () => {
		const provision = vi.fn().mockResolvedValue({ profileId: "profile" });
		const execution = { service: { provision } } as unknown as ReturnType<
			typeof createPrivateProfileExecution
		>;
		const app = createPrivateProfileControlRoutes(execution);
		const response = await app.request("http://local/operation", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				Authorization: "Bearer private-control-fixture",
			},
			body: JSON.stringify({
				action: "provision",
				scope: { projectId: "project", organizationId: "org" },
				input: { organizationId: "other", projectId: "other" },
			}),
		});
		expect(response.status).toBe(200);
		expect(provision).toHaveBeenCalledWith(
			expect.objectContaining({ projectId: "project", organizationId: "org" }),
		);
		expect(response.headers.get("Cache-Control")).toBe("no-store");
	});
	test("unsupported Docker runtime never claims hosted read-only-mount protection", async () => {
		const execution = createPrivateProfileExecution(
			{ name: "docker" } as SandboxRuntime,
			() => {
				throw new Error("unused");
			},
			() => {
				throw new Error("unused");
			},
		);
		expect(await execution.capability("project")).toMatchObject({
			available: false,
			reason: "HOSTED_BOAT_BACKEND_REQUIRED",
			protectionKind: "root-owned-file",
		});
		expect(mocks.evidence).not.toHaveBeenCalled();
	});
	test("missing actual hosted observations remain unavailable; no flag or environment bypass", async () => {
		vi.stubEnv("PLOY_PRIVATE_PROFILE_VERIFIED", "true");
		const execution = createPrivateProfileExecution(
			{ name: "boat" } as SandboxRuntime,
			() => {
				throw new Error("unused");
			},
			() => {
				throw new Error("unused");
			},
		);
		const result = await execution.capability("project");
		expect(result).toMatchObject({
			available: false,
			reason: "HOSTED_KERNEL_AND_ABSOLUTE_EXPIRY_PROOF_REQUIRED",
		});
		expect(result.sourceHash).toMatch(/^[a-f0-9]{64}$/);
		expect(mocks.evidence).toHaveBeenCalledWith({
			where: expect.objectContaining({
				projectId: "project",
				templateSnapshotId: "snapshot",
				sourceHash: result.sourceHash,
				provider: "boat",
			}),
		});
	});
}
describe(
	"private profile platform authorization and evidence gate",
	controlTests,
);

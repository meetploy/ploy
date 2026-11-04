import { beforeEach, describe, expect, it, vi, afterEach } from "vitest";

import { resourceOwnerFixture } from "@meetploy/sandbox-core/testing/resource-owner";

import { EXECUTION_CONTROLLER_HELPER_SHA256 } from "./execution-controller-install.js";
import {
	readResourceOwnerCertification,
	readResourceOwnerPinMetadata,
} from "./execution-resource-owner-certification.js";

const mocks = vi.hoisted(() => ({
	read: vi.fn(),
	create: vi.fn(),
	me: vi.fn(),
	organizations: vi.fn(),
	snapshot: vi.fn(),
}));
vi.mock("@meetploy/db", () => ({ pool: { PUBLIC: true } }));
vi.mock("@meetploy/db/resource-owner-scope", () => ({
	readResourceOwnerDatabaseSnapshot: mocks.read,
}));
vi.mock("./boat-runtime.js", () => ({ createBoatApi: mocks.create }));
function certificationReaderTests() {
	beforeEach(() => {
		vi.resetAllMocks();
		const f = resourceOwnerFixture();
		vi.stubEnv("BOAT_ORG", "PUBLIC-wallet");
		mocks.read.mockImplementation(async () => structuredClone(f.facts));
		mocks.me.mockResolvedValue({
			ok: true,
			user: {
				id: f.grant.native.accountId,
				accountStatus: "active",
				suspended: false,
				closed: false,
			},
		});
		mocks.organizations.mockResolvedValue({
			ok: true,
			orgs: [
				{
					id: f.grant.native.organizationId,
					name: "PUBLIC-wallet",
					role: "owner",
					active: false,
				},
			],
		});
		mocks.snapshot.mockResolvedValue({
			ok: true,
			snapshot: {
				name: f.grant.native.templateName,
				status: "ready",
				snapshotId: f.grant.native.templateSnapshotId,
			},
		});
		mocks.create.mockReturnValue({
			me: mocks.me,
			listOrganizations: mocks.organizations,
			getNamedSnapshot: mocks.snapshot,
		});
	});
	it("certifies actual closed platform observations, including a valid nondefault explicit owner org", async () => {
		const f = resourceOwnerFixture();
		const result = await readResourceOwnerCertification({
			organizationId: f.grant.organizationId,
			projectId: f.grant.projectId,
		});
		expect(result.status).toBe("active");
		expect(result.grantId).toBe(f.grant.grantId);
		expect(result.projection.native.organizationId).toBe(
			f.grant.native.organizationId,
		);
		expect(mocks.read).toHaveBeenCalledTimes(2);
		expect(mocks.me.mock.calls[0][0].signal).toBeInstanceOf(AbortSignal);
		expect(JSON.stringify(result)).not.toContain("PUBLIC-wallet");
	});
	it.each([
		"absent-grant",
		"revoked",
		"membership",
		"wrong-account",
		"suspended",
		"closed",
		"wrong-org",
		"member",
		"ambiguous",
		"snapshot",
		"db-drift",
	])(
		"denies %s without creating resources or returning substituted claims",
		async (kind) => {
			const f = resourceOwnerFixture();
			if (kind === "absent-grant") {
				delete (f.facts.policy.provenance as any).executionResourceOwnerGrant;
			}
			if (kind === "revoked") {
				f.grant.status = "revoked";
			}
			if (kind === "membership") {
				f.facts.membership.membershipUpdatedAt = "2026-11-04T00:00:00.001Z";
			}
			if (["absent-grant", "revoked", "membership"].includes(kind)) {
				mocks.read.mockResolvedValue(f.facts);
			}
			if (kind === "wrong-account") {
				mocks.me.mockResolvedValue({
					ok: true,
					user: {
						id: "other",
						accountStatus: "active",
						suspended: false,
						closed: false,
					},
				});
			}
			if (kind === "suspended") {
				mocks.me.mockResolvedValue({
					ok: true,
					user: {
						id: f.grant.native.accountId,
						accountStatus: "active",
						suspended: true,
						closed: false,
					},
				});
			}
			if (kind === "closed") {
				mocks.me.mockResolvedValue({
					ok: true,
					user: {
						id: f.grant.native.accountId,
						accountStatus: "closed",
						suspended: false,
						closed: true,
					},
				});
			}
			if (kind === "wrong-org") {
				mocks.organizations.mockResolvedValue({
					ok: true,
					orgs: [{ id: "other", name: "PUBLIC-wallet", role: "owner" }],
				});
			}
			if (kind === "member") {
				mocks.organizations.mockResolvedValue({
					ok: true,
					orgs: [
						{
							id: f.grant.native.organizationId,
							name: "PUBLIC-wallet",
							role: "member",
						},
					],
				});
			}
			if (kind === "ambiguous") {
				mocks.organizations.mockResolvedValue({
					ok: true,
					orgs: [
						{
							id: f.grant.native.organizationId,
							name: "PUBLIC-wallet",
							role: "owner",
						},
						{ id: "other", name: "PUBLIC-wallet", role: "owner" },
					],
				});
			}
			if (kind === "snapshot") {
				mocks.snapshot.mockResolvedValue({
					ok: true,
					snapshot: {
						name: f.grant.native.templateName,
						status: "ready",
						snapshotId: "other",
					},
				});
			}
			if (kind === "db-drift") {
				mocks.read
					.mockResolvedValueOnce(f.facts)
					.mockResolvedValueOnce({ ...f.facts, deploymentId: "other" });
			}
			await expect(
				readResourceOwnerCertification({
					organizationId: f.grant.organizationId,
					projectId: f.grant.projectId,
				}),
			).rejects.toThrow("RESOURCE_OWNER_CERTIFICATION_UNAVAILABLE");
		},
	);
	it("bounds a hung provider and cannot continue with late observations", async () => {
		vi.useFakeTimers();
		const timeout = vi
			.spyOn(AbortSignal, "timeout")
			.mockImplementation((milliseconds) => {
				const controller = new AbortController();
				setTimeout(() => controller.abort(), milliseconds);
				return controller.signal;
			});
		let release!: (value: unknown) => void;
		mocks.me.mockReturnValue(
			new Promise((resolve) => {
				release = resolve;
			}),
		);
		const operation = readResourceOwnerCertification({
			organizationId: "PUBLIC-org",
			projectId: "PUBLIC-project",
		});
		const rejection = expect(operation).rejects.toThrow(
			"RESOURCE_OWNER_CERTIFICATION_UNAVAILABLE",
		);
		try {
			await vi.advanceTimersByTimeAsync(5000);
			await rejection;
			release({ ok: true, user: {} });
			await Promise.resolve();
			expect(mocks.organizations).not.toHaveBeenCalled();
		} finally {
			timeout.mockRestore();
			vi.useRealTimers();
		}
	});
	it("pin metadata comes from actual native observation and the server artifact publication, never a proposed logical image", async () => {
		const f = resourceOwnerFixture();
		const recipe = {
			provider: "boat",
			providerOrg: f.grant.native.organizationId,
			template: f.grant.native.templateName,
			snapshotId: f.grant.native.templateSnapshotId,
			machineType: "small",
			platformControllerSha256: EXECUTION_CONTROLLER_HELPER_SHA256,
			configurationPolicyRevision: 7,
			policyPublicationHash: "b".repeat(64),
		};
		vi.stubEnv(
			"PLOY_EXECUTION_CONTROLLER_RECIPES_JSON",
			JSON.stringify({ [f.grant.backend.backendDeploymentId]: recipe }),
		);
		const result = await readResourceOwnerPinMetadata({
			organizationId: f.grant.organizationId,
			projectId: f.grant.projectId,
		});
		expect(result.platformControllerSha256).toBe(
			EXECUTION_CONTROLLER_HELPER_SHA256,
		);
		expect(result.templateSnapshotId).toBe(f.grant.native.templateSnapshotId);
		expect(result).not.toHaveProperty("logicalImage");
		expect(result).not.toHaveProperty("image");
	});
	it.each(["controller", "org", "snapshot"])(
		"rejects a mismatched server-published %s instead of echoing it as observation",
		async (kind) => {
			const f = resourceOwnerFixture();
			const recipe = {
				provider: "boat",
				providerOrg: f.grant.native.organizationId,
				template: f.grant.native.templateName,
				snapshotId: f.grant.native.templateSnapshotId,
				machineType: "small",
				platformControllerSha256: EXECUTION_CONTROLLER_HELPER_SHA256,
				configurationPolicyRevision: 7,
				policyPublicationHash: "b".repeat(64),
			};
			if (kind === "controller") {
				recipe.platformControllerSha256 = "b".repeat(64);
			}
			if (kind === "org") {
				recipe.providerOrg = "team_PUBLIC-other";
			}
			if (kind === "snapshot") {
				recipe.snapshotId = "PUBLIC-other";
			}
			vi.stubEnv(
				"PLOY_EXECUTION_CONTROLLER_RECIPES_JSON",
				JSON.stringify({ [f.grant.backend.backendDeploymentId]: recipe }),
			);
			await expect(
				readResourceOwnerPinMetadata({
					organizationId: f.grant.organizationId,
					projectId: f.grant.projectId,
				}),
			).rejects.toThrow("RESOURCE_OWNER_CERTIFICATION_UNAVAILABLE");
		},
	);
}
describe(
	"concrete privileged resource-owner certification reader",
	certificationReaderTests,
);
afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	vi.useRealTimers();
});

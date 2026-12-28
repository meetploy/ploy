import { describe, expect, it, vi } from "vitest";

import { pool, OrganizationRole } from "@meetploy/db";
import { readResourceOwnerDatabaseSnapshot } from "@meetploy/db/resource-owner-scope";
import { requestSignerBindingsSchema } from "@meetploy/sandbox-core/request-signer-bindings";
import { assertCurrentResourceOwnerIssuer } from "@meetploy/sandbox-core/resource-owner";

import * as boat from "./boat-runtime.js";
import { executionLedgerStore as store } from "./execution-ledger-store.js";
import { assertNativeResourceOwnerGrowth } from "./execution-resource-owner-preflight.js";
import { ownedPgFixture } from "./testing/execution-controller.fixture.js";

async function assertGrant(f: Awaited<ReturnType<typeof ownedPgFixture>>) {
	return await store.withAllocationLock(f.scope, () =>
		store.assertResourceOwnerGrant({
			organizationId: f.scope.organizationId,
			projectId: f.scope.projectId,
			issuerId: f.issuer.id,
		}),
	);
}
async function certifiedPositive() {
	const f = await ownedPgFixture(false, true);
	try {
		const facts = await readResourceOwnerDatabaseSnapshot(pool, f.scope);
		expect(() =>
			assertCurrentResourceOwnerIssuer(f.issuer, facts),
		).not.toThrow();
		await expect(assertGrant(f)).resolves.toBeUndefined();
		const provider = vi
			.spyOn(boat, "createBoatApi")
			.mockReturnValue(f.resourceOwnerApi);
		try {
			const certificate = await assertNativeResourceOwnerGrowth(
				f.scope,
				f.attemptId,
			);
			expect(certificate.projection.native.organizationId).toBe(
				f.resourceOwnerRecipe.providerOrg,
			);
			expect(certificate.projection.native.templateName).toBe(
				f.resourceOwnerRecipe.template,
			);
			expect(provider).toHaveBeenCalled();
		} finally {
			provider.mockRestore();
		}
	} finally {
		await f.cleanup();
	}
}
async function certifiedNegative(kind: string) {
	const f = await ownedPgFixture(false, true);
	const providerFactory = vi
		.spyOn(boat, "createBoatApi")
		.mockReturnValue(f.resourceOwnerApi);
	try {
		await expect(assertGrant(f)).resolves.toBeUndefined();
		const where = [f.scope.projectId, f.scope.organizationId];
		if (kind === "grant-revoked") {
			await pool.query(
				"UPDATE sandbox_project_policy SET provenance=jsonb_set(provenance,'{executionResourceOwnerGrant,status}','\"revoked\"') WHERE project_id=$1 AND organization_id=$2",
				where,
			);
		}
		if (kind === "membership") {
			await pool.query(
				"UPDATE user_organization SET role=$1 WHERE id=$2 AND organization_id=$3",
				[
					OrganizationRole.DEVELOPER,
					f.ownerFixture.membershipId,
					f.scope.organizationId,
				],
			);
		}
		if (kind === "policy-disabled") {
			await pool.query(
				"UPDATE sandbox_project_policy SET disabled_at=now() WHERE project_id=$1 AND organization_id=$2",
				where,
			);
		}
		if (kind === "policy-revision") {
			await pool.query(
				"UPDATE sandbox_project_policy SET revision=revision+1 WHERE project_id=$1 AND organization_id=$2",
				where,
			);
		}
		if (kind === "host") {
			await pool.query(
				"UPDATE custom_domain SET verified=false WHERE project_id=$1",
				[f.scope.projectId],
			);
		}
		if (kind === "backend-spki") {
			await pool.query(
				"UPDATE trusted_backend_issuer SET public_key=$1 WHERE id=$2 AND organization_id=$3 AND project_id=$4",
				[
					f.issuer.publicMetadata.keys.find(
						(key) => key.role === "platform-request",
					)!.publicKey,
					f.issuer.id,
					f.scope.organizationId,
					f.scope.projectId,
				],
			);
		}
		if (kind === "certificate") {
			await pool.query(
				"UPDATE trusted_backend_issuer SET certified_resource_owner_scope_hash=$1 WHERE id=$2 AND organization_id=$3 AND project_id=$4",
				[
					"0".repeat(64),
					f.issuer.id,
					f.scope.organizationId,
					f.scope.projectId,
				],
			);
		}
		if (kind === "native-scope") {
			await pool.query(
				"UPDATE sandbox_project_policy SET provenance=jsonb_set(provenance,'{executionResourceOwnerGrant,native,organizationId}','\"PUBLIC-other-native-org\"') WHERE project_id=$1 AND organization_id=$2",
				where,
			);
		}
		if (["request-revoked", "request-key", "private-spki"].includes(kind)) {
			const raw = process.env.PLOY_EXECUTION_REQUEST_SIGNER_BINDINGS_JSON!;
			const registry = requestSignerBindingsSchema.parse(JSON.parse(raw));
			const binding = registry.bindings.find(
				(record) => record.scope.projectId === f.scope.projectId,
			)!;
			if (kind === "request-revoked") {
				binding.key.status = "revoked";
			}
			if (kind === "request-key") {
				binding.key.publicKeySha256 = "0".repeat(64);
			}
			process.env.PLOY_EXECUTION_REQUEST_SIGNER_BINDINGS_JSON =
				JSON.stringify(registry);
			if (kind === "private-spki") {
				const signers = await f.options.loadSigners();
				process.env.PLOY_EXECUTION_REQUEST_SIGNERS_JSON = JSON.stringify({
					[f.issuer.publicMetadata.requestPrivateKeyRef]:
						signers.evidence.privateKey,
				});
			}
		}
		await expect(assertGrant(f)).rejects.toThrow(
			kind === "backend-spki"
				? "Issuer/public key metadata scope mismatch"
				: "EXECUTION_RESOURCE_OWNER_REVOKED",
		);
		expect(providerFactory).not.toHaveBeenCalled();
		const preserved = await store.attempt(f.scope, f.attemptId);
		expect(preserved?.providerHandle).toBeNull();
		expect(preserved?.journal.slots.create).toBeUndefined();
	} finally {
		providerFactory.mockRestore();
		await f.cleanup();
	}
}
async function namespaceNegative() {
	const f = await ownedPgFixture(false, true);
	try {
		await expect(
			store.withAllocationLock(f.scope, () =>
				store.assertResourceOwnerGrant({
					organizationId: f.scope.organizationId + "-unowned",
					projectId: f.scope.projectId,
					issuerId: f.issuer.id,
				}),
			),
		).rejects.toThrow("EXECUTION_RESOURCE_OWNER_REVOKED");
	} finally {
		await f.cleanup();
	}
}
async function nativeObservationNegative(kind: string) {
	const f = await ownedPgFixture(false, true);
	const provider = vi
		.spyOn(boat, "createBoatApi")
		.mockReturnValue(f.resourceOwnerApi);
	let restore = () => {};
	try {
		if (kind === "membership") {
			const denied = vi
				.spyOn(f.resourceOwnerApi, "listOrganizations")
				.mockResolvedValue({
					ok: true,
					orgs: [
						{
							id: f.resourceOwnerRecipe.providerOrg,
							name: "PUBLIC",
							type: "org",
							role: "member",
						},
					],
				} as Awaited<ReturnType<typeof f.resourceOwnerApi.listOrganizations>>);
			restore = () => denied.mockRestore();
		} else {
			const denied = vi
				.spyOn(f.resourceOwnerApi, "getNamedSnapshot")
				.mockResolvedValue({
					ok: true,
					snapshot: {
						name: f.resourceOwnerRecipe.template,
						status: "ready",
						snapshotId: "PUBLIC-wrong-snapshot",
						sourceSandboxId: "bx_wrong",
					},
				} as Awaited<ReturnType<typeof f.resourceOwnerApi.getNamedSnapshot>>);
			restore = () => denied.mockRestore();
		}
		await expect(
			assertNativeResourceOwnerGrowth(f.scope, f.attemptId),
		).rejects.toThrow("EXECUTION_RESOURCE_OWNER_REVOKED");
	} finally {
		restore();
		provider.mockRestore();
		await f.cleanup();
	}
}
describe.skipIf(process.env.PLOY_EXECUTION_LEDGER_PG_TEST !== "1")(
	"actual certified synthetic PostgreSQL owner fixture",
	() => {
		it(
			"uses actual DB facts, grant/projection/issuer and scoped signer with read-only fake native transport",
			certifiedPositive,
		);
		it.each([
			"grant-revoked",
			"membership",
			"policy-disabled",
			"policy-revision",
			"host",
			"backend-spki",
			"certificate",
			"native-scope",
			"request-revoked",
			"request-key",
			"private-spki",
		])("retains real denial for %s", certifiedNegative);
		it("retains organization/project namespace denial", namespaceNegative);
		it.each(["membership", "snapshot"])(
			"retains actual native owner/snapshot observation denial for %s",
			nativeObservationNegative,
		);
	},
);

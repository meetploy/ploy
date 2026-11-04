import { describe, expect, it } from "vitest";

import {
	makeResourceOwnerCertification,
	resourceOwnerCertificationHash,
	resourceOwnerCertificationSchema,
	resourceOwnerGrantSchema,
	resourceOwnerProjectionFromFacts,
	assertCurrentResourceOwnerIssuer,
	preserveResourceOwnerGrantProvenance,
	assertManagedResourceOwnerTemplate,
} from "./execution-resource-owner.js";
import {
	resourceOwnerFixture,
	resourceOwnerIssuerFixture,
} from "./testing/execution-resource-owner.fixture.js";

function certificationTests() {
	it("binds verified platform facts with a stable domain-separated hash, not observation time", () => {
		const { facts, grant } = resourceOwnerFixture();
		const projection = resourceOwnerProjectionFromFacts(facts, grant);
		const first = makeResourceOwnerCertification(projection, 1000),
			next = makeResourceOwnerCertification(projection, 1001);
		expect(first.scope.certifiedResourceOwnerScopeHash).toBe(
			resourceOwnerCertificationHash(projection),
		);
		expect(next.scope.certifiedResourceOwnerScopeHash).toBe(
			first.scope.certifiedResourceOwnerScopeHash,
		);
		expect(first.backendPublicKeySha256).toBe(
			grant.backend.signer.publicKeySha256,
		);
	});
	it.each([
		"absent-membership",
		"demoted",
		"role-ABA",
		"membership-recreated",
		"org-owner",
		"deployment",
		"policy-revision",
		"native-snapshot",
		"revoked",
		"resource-rebound",
		"caller-origin",
	])("rejects %s without substituting Source/descriptor authority", (kind) => {
		const { facts, grant } = resourceOwnerFixture();
		if (kind === "absent-membership") {
			(facts as any).membership = null;
		}
		if (kind === "demoted") {
			(facts.membership as { role: string }).role = "viewer";
		}
		if (kind === "role-ABA") {
			facts.membership.membershipUpdatedAt = "2026-11-04T00:00:00.001Z";
		}
		if (kind === "membership-recreated") {
			facts.membership.membershipId = "PUBLIC-new-membership";
		}
		if (kind === "org-owner") {
			facts.resources.databaseBindings[0].ownerOrganizationId =
				"PUBLIC-other-org";
		}
		if (kind === "deployment") {
			facts.deploymentId = "PUBLIC-other-deployment";
		}
		if (kind === "policy-revision") {
			facts.policy.revision++;
		}
		if (kind === "native-snapshot") {
			facts.policy.templateSnapshotId = "PUBLIC-other-snapshot";
		}
		if (kind === "revoked") {
			grant.status = "revoked";
		}
		if (kind === "resource-rebound") {
			facts.resources.cacheBindings[0].cacheId = "PUBLIC-other-cache";
		}
		if (kind === "caller-origin") {
			grant.backend.canonicalBackendOrigin = "https://caller.example.invalid";
		}
		expect(() => resourceOwnerProjectionFromFacts(facts, grant)).toThrow();
	});
	it("does not accept self-asserted Source certification or unknown grant fields", () => {
		const { grant } = resourceOwnerFixture();
		expect(() =>
			resourceOwnerGrantSchema.parse({
				...grant,
				certifiedResourceOwnerScopeHash: "a".repeat(64),
			}),
		).toThrow();
	});
	it.each(["scope", "hash", "signer", "revision"])(
		"rejects a mismatched certificate %s envelope",
		(kind) => {
			const { facts, grant } = resourceOwnerFixture();
			const result = makeResourceOwnerCertification(
				resourceOwnerProjectionFromFacts(facts, grant),
				1000,
			);
			if (kind === "scope") {
				result.scope.projectId = "PUBLIC-other-project";
			}
			if (kind === "hash") {
				result.scope.certifiedResourceOwnerScopeHash = "b".repeat(64);
			}
			if (kind === "signer") {
				result.backendPublicKeySha256 = "b".repeat(64);
			}
			if (kind === "revision") {
				result.grantRevision++;
			}
			expect(() => resourceOwnerCertificationSchema.parse(result)).toThrow();
		},
	);
}
describe(
	"privileged resource-owner certification projection",
	certificationTests,
);
function currentIssuerRevocationTests() {
	it("accepts an enrolled issuer only while its actual current platform grant and DER signer still match", () => {
		const f = resourceOwnerIssuerFixture();
		expect(() =>
			assertCurrentResourceOwnerIssuer(f.issuer, f.facts),
		).not.toThrow();
	});
	it.each([
		"membership-ABA",
		"revoke",
		"binding",
		"policy",
		"scope",
		"signer",
		"copied-hash",
		"resource-owner",
	])(
		"rejects post-enrollment %s instead of treating a saved certificate as evergreen",
		(kind) => {
			const f = resourceOwnerIssuerFixture();
			if (kind === "membership-ABA") {
				f.facts.membership.membershipUpdatedAt = "2026-11-04T00:00:00.001Z";
			}
			if (kind === "revoke") {
				f.grant.status = "revoked";
			}
			if (kind === "binding") {
				f.facts.resources.databaseBindings[0].databaseId = "PUBLIC-other-db";
			}
			if (kind === "policy") {
				f.facts.policy.revision++;
			}
			if (kind === "scope") {
				f.issuer.backendPrincipalId = "PUBLIC-other-principal";
			}
			if (kind === "signer") {
				f.issuer.publicMetadata.keys[0].keyId = "PUBLIC-other-key";
			}
			if (kind === "copied-hash") {
				f.issuer.certifiedResourceOwnerScopeHash =
					f.issuer.publicMetadata.delegationHash;
			}
			if (kind === "resource-owner") {
				f.facts.resources.cacheBindings[0].ownerOrganizationId =
					"PUBLIC-other-org";
			}
			expect(() =>
				assertCurrentResourceOwnerIssuer(f.issuer, f.facts),
			).toThrow();
		},
	);
}
describe(
	"current post-enrollment resource-owner revocation",
	currentIssuerRevocationTests,
);
function reservedGrantProvenanceTests() {
	it("ordinary provenance cannot mint a reserved approval or replace a revoked approver", () => {
		const { grant } = resourceOwnerFixture();
		expect(() =>
			preserveResourceOwnerGrantProvenance(
				{ executionResourceOwnerGrant: grant },
				null,
			),
		).toThrow("RESOURCE_OWNER_GRANT_RESERVED");
		const previous = {
			executionResourceOwnerGrant: { ...grant, status: "revoked" },
		};
		expect(() =>
			preserveResourceOwnerGrantProvenance(
				{
					executionResourceOwnerGrant: {
						...grant,
						approvedBy: {
							...grant.approvedBy,
							userId: "PUBLIC-other-active-owner",
						},
					},
				},
				previous,
			),
		).toThrow("RESOURCE_OWNER_GRANT_RESERVED");
	});
	it.each(["active", "revoked"])(
		"preserves the exact server %s grant/tombstone across unrelated metadata or provider replacement",
		(status) => {
			const { grant } = resourceOwnerFixture();
			const reserved = { ...grant, status };
			const previous = {
				executionResourceOwnerGrant: reserved,
				obsoleteTemplate: "PUBLIC-old",
			};
			expect(
				preserveResourceOwnerGrantProvenance(
					{ templateName: "PUBLIC-new" },
					previous,
				),
			).toEqual({
				templateName: "PUBLIC-new",
				executionResourceOwnerGrant: reserved,
			});
			expect(preserveResourceOwnerGrantProvenance(null, previous)).toEqual({
				executionResourceOwnerGrant: reserved,
			});
			expect(reserved.revision).toBe(1);
			expect(reserved.policyRevision).toBe(7);
		},
	);
	it("accepts only an unchanged reserved server copy, including canonical property reordering", () => {
		const { grant } = resourceOwnerFixture();
		const previous = { executionResourceOwnerGrant: grant };
		const reordered = Object.fromEntries(Object.entries(grant).reverse());
		expect(
			preserveResourceOwnerGrantProvenance(
				{ executionResourceOwnerGrant: reordered, other: true },
				previous,
			),
		).toEqual({ executionResourceOwnerGrant: grant, other: true });
	});
}
describe(
	"server-only resource-owner grant provenance namespace",
	reservedGrantProvenanceTests,
);
function managedTemplateTests() {
	it("accepts only the server recipe-hash namespace, not an arbitrary manually mutable name", () => {
		const f = resourceOwnerFixture();
		expect(() =>
			assertManagedResourceOwnerTemplate(f.facts.policy),
		).not.toThrow();
		expect(() =>
			assertManagedResourceOwnerTemplate({
				...f.facts.policy,
				templateName: "PUBLIC-manual-name",
			}),
		).toThrow("RESOURCE_OWNER_TEMPLATE_NOT_MANAGED");
	});
	it.each(["operation", "hash", "snapshot"])(
		"rejects missing or changed %s provenance rather than treating a software description as provider-origin proof",
		(kind) => {
			const f = resourceOwnerFixture();
			if (kind === "operation") {
				f.facts.policy.provenance.operationId = "";
			}
			if (kind === "hash") {
				f.facts.policy.provenance.recipeHash = "sha256:" + "d".repeat(64);
			}
			if (kind === "snapshot") {
				f.facts.policy.provenance.templateSnapshotId = "PUBLIC-other-snapshot";
			}
			expect(() => assertManagedResourceOwnerTemplate(f.facts.policy)).toThrow(
				"RESOURCE_OWNER_TEMPLATE_NOT_MANAGED",
			);
		},
	);
}
describe(
	"managed append-only native template eligibility",
	managedTemplateTests,
);

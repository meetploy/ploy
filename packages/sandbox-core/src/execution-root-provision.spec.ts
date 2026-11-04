import { describe, expect, it } from "vitest";

import {
	signPlatformRootTransportProvisionGrant,
	verifyPlatformRootTransportProvisionGrant,
	rootTransportProvisionEnvelopeHash,
} from "./execution-root-provision.js";
import {
	sealRootTransportTicket,
	openRootTransportTicket,
	rootRecipientEvidenceHash,
} from "./execution-root-transport.js";
import { rootTransportFixture } from "./testing/execution-root-transport.fixture.js";

function fixture() {
	const f = rootTransportFixture(),
		envelope = sealRootTransportTicket(
			f.ticket,
			f.context,
			f.evidence,
			f.ready,
			f.trust,
			f.now,
			f.material,
		),
		e = f.evidence;
	const input = {
		version: 1,
		authorityClass: "platform-root-transport-provision",
		purpose: "execution-root-transport",
		audience: e.audience,
		platformIssuerId: e.platformIssuerId,
		keyId: e.keyId,
		keyRevision: e.keyRevision,
		registryRevision: e.registryRevision,
		backendDeploymentId: e.backendDeploymentId,
		context: f.context,
		recipientEvidenceHash: rootRecipientEvidenceHash(e),
		envelopeHash: rootTransportProvisionEnvelopeHash(envelope),
		issuedAt: 2252,
		expiresAt: e.expiresAt,
	};
	const grant = signPlatformRootTransportProvisionGrant(
		input,
		f.evidencePrivateKey,
	);
	return { ...f, envelope, input, grant };
}
function provisionTests() {
	it("verifies a separately authenticated host grant over the full envelope, never KEM alone", () => {
		const f = fixture();
		expect(
			verifyPlatformRootTransportProvisionGrant(
				f.grant,
				f.envelope,
				f.context,
				f.evidence,
				f.ready,
				f.trust,
				f.now,
			),
		).toEqual(f.grant);
	});
	it("publicly valid resealing wrong ticket B decrypts but MUST fail the original authenticated grant A", () => {
		const f = fixture(),
			wrong = Buffer.alloc(32, 0xb6),
			resealed = sealRootTransportTicket(
				wrong,
				f.context,
				f.evidence,
				f.ready,
				f.trust,
				f.now,
			);
		expect(
			openRootTransportTicket(
				resealed,
				f.context,
				f.evidence,
				f.ready,
				f.trust,
				f.recipientPrivateKey,
				f.now,
			),
		).toEqual(wrong);
		expect(() =>
			verifyPlatformRootTransportProvisionGrant(
				f.grant,
				resealed,
				f.context,
				f.evidence,
				f.ready,
				f.trust,
				f.now,
			),
		).toThrow("EXECUTION_ROOT_PROVISION_INVALID");
	});
	it.each([2251, 3250, NaN, 2260.5])(
		"rejects future/expired/invalid now %s",
		(now) => {
			const f = fixture();
			expect(() =>
				verifyPlatformRootTransportProvisionGrant(
					f.grant,
					f.envelope,
					f.context,
					f.evidence,
					f.ready,
					f.trust,
					now,
				),
			).toThrow("EXECUTION_ROOT_PROVISION_INVALID");
		},
	);
	it.each(["envelopeHash", "recipientEvidenceHash", "signature"])(
		"rejects altered grant %s",
		(field) => {
			const f = fixture(),
				value = field === "signature" ? "A".repeat(86) : "f".repeat(64);
			expect(() =>
				verifyPlatformRootTransportProvisionGrant(
					{ ...f.grant, [field]: value },
					f.envelope,
					f.context,
					f.evidence,
					f.ready,
					f.trust,
					f.now,
				),
			).toThrow("EXECUTION_ROOT_PROVISION_INVALID");
		},
	);
	it("even a validly re-signed grant cannot extend the original recipient evidence expiry", () => {
		const f = fixture(),
			grant = signPlatformRootTransportProvisionGrant(
				{ ...f.input, expiresAt: f.evidence.expiresAt + 1 },
				f.evidencePrivateKey,
			);
		expect(() =>
			verifyPlatformRootTransportProvisionGrant(
				grant,
				f.envelope,
				f.context,
				f.evidence,
				f.ready,
				f.trust,
				f.now,
			),
		).toThrow("EXECUTION_ROOT_PROVISION_INVALID");
	});
	it("requires exact OWN expected context and original provision ID", () => {
		const f = fixture();
		expect(() =>
			verifyPlatformRootTransportProvisionGrant(
				f.grant,
				f.envelope,
				{ ...f.context, provisionId: "another" },
				f.evidence,
				f.ready,
				f.trust,
				f.now,
			),
		).toThrow("EXECUTION_ROOT_PROVISION_INVALID");
	});
	it("cannot replace the grant with recipient evidence, a boolean or a revoked current signer", () => {
		const f = fixture();
		for (const raw of [
			f.evidence,
			true,
			{ ...f.grant, authorityClass: "platform-root-recipient-evidence" },
		]) {
			expect(() =>
				verifyPlatformRootTransportProvisionGrant(
					raw,
					f.envelope,
					f.context,
					f.evidence,
					f.ready,
					f.trust,
					f.now,
				),
			).toThrow("EXECUTION_ROOT_PROVISION_INVALID");
		}
		f.trust.keys.find((k) => k.role === "controller-evidence")!.status =
			"revoked";
		expect(() =>
			verifyPlatformRootTransportProvisionGrant(
				f.grant,
				f.envelope,
				f.context,
				f.evidence,
				f.ready,
				f.trust,
				f.now,
			),
		).toThrow("EXECUTION_ROOT_PROVISION_INVALID");
	});
}
describe(
	"pure separate provisioning sender-authentication, not Root install/handle authority",
	provisionTests,
);

import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { executionSignedBytes } from "./execution-authority.js";
import {
	verifyPlatformRootTransportProvisionGrant,
	rootTransportProvisionEnvelopeHash,
} from "./execution-root-provision.js";

import type { ControllerReadyEvidence } from "./execution-proof-contract.js";
import type { ExecutionRegistrationPublicTrust } from "./execution-registration.js";
import type { PlatformRootTransportProvisionGrant } from "./execution-root-provision.js";
import type {
	RootTransportContext,
	RootTransportEnvelope,
	PlatformRootRecipientEvidence,
} from "./execution-root-transport.js";

const v = JSON.parse(
	readFileSync(
		new URL("./execution-root-provision.vectors.json", import.meta.url),
		"utf8",
	),
) as {
	context: RootTransportContext;
	envelope: RootTransportEnvelope;
	evidence: PlatformRootRecipientEvidence;
	ready: ControllerReadyEvidence;
	trust: ExecutionRegistrationPublicTrust;
	grant: PlatformRootTransportProvisionGrant;
	now: number;
	grantCanonical: string;
	negative: {
		publiclyResealedEnvelope: RootTransportEnvelope;
		copiedGrantMustReject: PlatformRootTransportProvisionGrant;
	};
};
function provisionVectors() {
	it("positive full-envelope hash and signed grant canonical bytes match", () => {
		expect(rootTransportProvisionEnvelopeHash(v.envelope)).toBe(
			v.grant.envelopeHash,
		);
		expect(executionSignedBytes(v.grant).toString("utf8")).toBe(
			v.grantCanonical,
		);
		expect(
			verifyPlatformRootTransportProvisionGrant(
				v.grantCanonical,
				v.envelope,
				v.context,
				v.evidence,
				v.ready,
				v.trust,
				v.now,
			),
		).toEqual(v.grant);
	});
	it("negative public reseal vector cannot use the original authenticated host grant", () => {
		expect(() =>
			verifyPlatformRootTransportProvisionGrant(
				v.negative.copiedGrantMustReject,
				v.negative.publiclyResealedEnvelope,
				v.context,
				v.evidence,
				v.ready,
				v.trust,
				v.now,
			),
		).toThrow("EXECUTION_ROOT_PROVISION_INVALID");
	});
}
describe(
	"PUBLIC SYNTHETIC positive/negative sender-authenticated provisioning vectors",
	provisionVectors,
);

import { createHash, createPrivateKey } from "node:crypto";
import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { executionSignedBytes } from "./execution-authority.js";
import {
	openRootTransportTicket,
	sealRootTransportTicket,
	rootTransportEnvelopeAad,
} from "./execution-root-transport.js";

import type { ControllerReadyEvidence } from "./execution-proof-contract.js";
import type { ExecutionRegistrationPublicTrust } from "./execution-registration.js";
import type {
	RootTransportContext,
	PlatformRootRecipientEvidence,
	RootTransportEnvelope,
} from "./execution-root-transport.js";

const vector = JSON.parse(
	readFileSync(
		new URL("./execution-root-transport.vectors.json", import.meta.url),
		"utf8",
	),
) as {
	context: RootTransportContext;
	evidence: PlatformRootRecipientEvidence;
	ready: ControllerReadyEvidence;
	trust: ExecutionRegistrationPublicTrust;
	envelope: RootTransportEnvelope;
	now: number;
	recipientPrivateKeyPkcs8: string;
	senderPrivateKeyPkcs8: string;
	ticketBase64url: string;
	aadCanonical: string;
	hkdfInfoSha256: string;
	envelopeCanonical: string;
};
function rootTransportVectorTests() {
	it("retains exact canonical envelope, v1 AAD and fixed32B digest", () => {
		const aad = rootTransportEnvelopeAad(
			vector.context,
			vector.envelope.recipientEvidenceHash,
			vector.envelope.senderPublicKeySpki,
		);
		expect(aad.toString("utf8")).toBe(vector.aadCanonical);
		expect(createHash("sha256").update(aad).digest("hex")).toBe(
			vector.hkdfInfoSha256,
		);
		expect(executionSignedBytes(vector.envelope).toString("utf8")).toBe(
			vector.envelopeCanonical,
		);
	});
	it("deterministically reseals PUBLIC synthetic material without serializing ticket into the envelope", () => {
		const senderPrivateKey = createPrivateKey({
			key: Buffer.from(vector.senderPrivateKeyPkcs8, "base64url"),
			type: "pkcs8",
			format: "der",
		});
		const envelope = sealRootTransportTicket(
			Buffer.from(vector.ticketBase64url, "base64url"),
			vector.context,
			vector.evidence,
			vector.ready,
			vector.trust,
			vector.now,
			{
				senderPrivateKey,
				nonce: Buffer.from(vector.envelope.nonce, "base64url"),
			},
		);
		expect(envelope).toEqual(vector.envelope);
		expect(vector.envelopeCanonical.includes(vector.ticketBase64url)).toBe(
			false,
		);
	});
	it("decrypts with only the correct Root recipient private sidecar plus expected immutable context", () => {
		const recipient = createPrivateKey({
			key: Buffer.from(vector.recipientPrivateKeyPkcs8, "base64url"),
			type: "pkcs8",
			format: "der",
		});
		expect(
			openRootTransportTicket(
				vector.envelopeCanonical,
				vector.context,
				vector.evidence,
				vector.ready,
				vector.trust,
				recipient,
				vector.now,
			).toString("base64url"),
		).toBe(vector.ticketBase64url);
	});
}
describe(
	"PUBLIC SYNTHETIC Root recipient KEM cross-vector; no actual provisioning",
	rootTransportVectorTests,
);

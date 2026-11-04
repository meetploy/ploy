import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { executionSignedBytes } from "../packages/sandbox-core/src/execution-authority.js";
import { rootTransportFixture } from "../packages/sandbox-core/src/testing/execution-root-transport.fixture.js";
import {
	sealRootTransportTicket,
	rootTransportEnvelopeAad,
} from "../packages/sandbox-core/src/execution-root-transport.js";
const f = rootTransportFixture();
const envelope = sealRootTransportTicket(
		f.ticket,
		f.context,
		f.evidence,
		f.ready,
		f.trust,
		f.now,
		f.material,
	),
	aad = rootTransportEnvelopeAad(
		f.context,
		envelope.recipientEvidenceHash,
		envelope.senderPublicKeySpki,
	);
const value = {
	kind: "PUBLIC SYNTHETIC ONLY. Private-key and ticket fields are OFF-WIRE test SIDECARS, never enrolled or installed secrets.",
	version: 1,
	context: f.context,
	evidence: f.evidence,
	ready: f.ready,
	trust: f.trust,
	envelope,
	now: f.now,
	recipientPrivateKeyPkcs8: f.recipientPrivateKey
		.export({ type: "pkcs8", format: "der" })
		.toString("base64url"),
	senderPrivateKeyPkcs8: f.senderPrivateKey
		.export({ type: "pkcs8", format: "der" })
		.toString("base64url"),
	ticketBase64url: f.ticket.toString("base64url"),
	aadCanonical: aad.toString("utf8"),
	hkdfInfoSha256: createHash("sha256").update(aad).digest("hex"),
	envelopeCanonical: executionSignedBytes(envelope).toString("utf8"),
};
writeFileSync(
	new URL(
		"../packages/sandbox-core/src/execution-root-transport.vectors.json",
		import.meta.url,
	),
	`${JSON.stringify(value, null, 2)}\n`,
);

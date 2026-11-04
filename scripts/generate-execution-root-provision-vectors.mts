import { writeFileSync } from "node:fs";
import { executionSignedBytes } from "../packages/sandbox-core/src/execution-authority.js";
import { rootTransportFixture } from "../packages/sandbox-core/src/testing/execution-root-transport.fixture.js";
import {
	sealRootTransportTicket,
	rootRecipientEvidenceHash,
} from "../packages/sandbox-core/src/execution-root-transport.js";
import {
	rootTransportProvisionEnvelopeHash,
	signPlatformRootTransportProvisionGrant,
} from "../packages/sandbox-core/src/execution-root-provision.js";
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
const wrongTicket = Buffer.alloc(32, 0xb6),
	wrongEnvelope = sealRootTransportTicket(
		wrongTicket,
		f.context,
		f.evidence,
		f.ready,
		f.trust,
		f.now,
		{ senderPrivateKey: f.senderPrivateKey, nonce: Buffer.alloc(12, 0x74) },
	);
const value = {
	kind: "PUBLIC SYNTHETIC ONLY; genuine install/provision/host intent is NOT represented by these fixtures",
	version: 1,
	context: f.context,
	evidence: e,
	ready: f.ready,
	trust: f.trust,
	envelope,
	grant,
	now: f.now,
	grantCanonical: executionSignedBytes(grant).toString("utf8"),
	negative: {
		wrongTicketPublicSidecar: wrongTicket.toString("base64url"),
		publiclyResealedEnvelope: wrongEnvelope,
		copiedGrantMustReject: grant,
	},
};
writeFileSync(
	new URL(
		"../packages/sandbox-core/src/execution-root-provision.vectors.json",
		import.meta.url,
	),
	`${JSON.stringify(value, null, 2)}\n`,
);

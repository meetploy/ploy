import { generateKeyPairSync } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

import { deriveInitialExecutionAdmission } from "../packages/sandbox-core/src/execution-admission.js";
import { trustedExecutionIssuerSchema } from "../packages/sandbox-core/src/execution-ledger.js";
import {
	signExecutionRegistrationRequest,
	verifyExecutionRegistrationRequest,
	signExecutionRegistrationReceipt,
	verifyExecutionRegistrationReceipt,
	executionRegistrationPublicTrust,
} from "../packages/sandbox-core/src/execution-registration.js";

const admission = JSON.parse(
	readFileSync(
		new URL(
			"../packages/sandbox-core/src/execution-admission.vectors.json",
			import.meta.url,
		),
		"utf8",
	),
) as { initial: { input: unknown } };
const derived = deriveInitialExecutionAdmission(admission.initial.input);
const enrollment = derived.descriptor.enrollment;
const backend = generateKeyPairSync("ed25519");
const platform = generateKeyPairSync("ed25519");
const backendPrivate = backend.privateKey
	.export({ type: "pkcs8", format: "pem" })
	.toString();
const platformPrivate = platform.privateKey
	.export({ type: "pkcs8", format: "pem" })
	.toString();
const publicKey = backend.publicKey
	.export({ type: "spki", format: "pem" })
	.toString();
const scope = {
	backendDeploymentId: enrollment.backendDeploymentId,
	organizationId: enrollment.organizationId,
	projectId: enrollment.projectId,
	delegationHash: enrollment.delegationHash,
	status: "active" as const,
};
const issuer = trustedExecutionIssuerSchema.parse({
	id: enrollment.allocationIssuerId,
	organizationId: enrollment.organizationId,
	projectId: enrollment.projectId,
	trustedBackendOwnerId: enrollment.trustedBackendOwnerId,
	backendPrincipalId: enrollment.backendPrincipalId,
	backendDeploymentId: enrollment.backendDeploymentId,
	issuerRevision: 2,
	keyRevision: 3,
	publicKey,
	certifiedResourceOwnerScopeHash: enrollment.delegationHash,
	status: "active",
	publicMetadata: {
		schemaVersion: 2,
		backendOrigin: "https://SYNTHETIC.invalid",
		delegationHash: enrollment.delegationHash,
		requestKeyId: "platform-request",
		requestPrivateKeyRef: "SYNTHETIC-server-reference-NOT-a-key",
		keys: [
			{
				...scope,
				issuerId: enrollment.allocationIssuerId,
				issuerRevision: 2,
				keyId: enrollment.backendResponseSigner.keyId,
				keyRevision: 3,
				registryRevision: 4,
				role: "backend-response",
				publicKey,
			},
			{
				...scope,
				issuerId: "SYNTHETIC-platform",
				issuerRevision: 1,
				keyId: "platform-request",
				keyRevision: 1,
				registryRevision: 1,
				role: "platform-request",
				publicKey: platform.publicKey
					.export({ type: "spki", format: "pem" })
					.toString(),
			},
		],
	},
});
const base = {
	version: 2,
	authorityClass: "backend-execution-request",
	purpose: "execution-recovery",
	issuerId: issuer.id,
	issuerRevision: 2,
	keyId: enrollment.backendResponseSigner.keyId,
	keyRevision: 3,
	registryRevision: 4,
	nonce: "A".repeat(43),
	issuedAt: 2000,
	expiresAt: 32000,
	descriptor: derived.descriptor,
};
const initial = signExecutionRegistrationRequest(
	{
		...base,
		action: "register-initial",
		audience: "ploy:execution-admission:v1",
	},
	backendPrivate,
);
const metadata = signExecutionRegistrationRequest(
	{
		...base,
		action: "initial-metadata",
		audience: "ploy:execution-read:v1",
		issuedAt: 200000,
		expiresAt: 230000,
	},
	backendPrivate,
);
function receipt(request: typeof initial, issuedAt: number) {
	return signExecutionRegistrationReceipt(
		{
			version: 2,
			authorityClass: "platform-execution-receipt",
			purpose: "execution-recovery",
			action: request.action,
			audience: `backend-execution:${issuer.backendDeploymentId}:v2`,
			platformIssuerId: "SYNTHETIC-platform",
			keyId: "platform-request",
			keyRevision: 1,
			registryRevision: 1,
			nonce: request.nonce,
			requestHash: request.requestHash,
			issuedAt,
			expiresAt: request.expiresAt,
			registration: {
				registrationId: derived.receipts.originalAdmissionReceiptId,
				allocationId: derived.allocationId,
				attemptId: derived.subject.attemptId,
				epoch: 1,
				bootId: derived.subject.bootId,
				parentContentHash: derived.parentContentHash,
				reservationIntentHash: derived.reservationIntentHash,
				originalExecutionExpiresAt: derived.subject.executionExpiresAt,
				state: "reserved",
			},
		},
		platformPrivate,
	);
}
const initialReceipt = receipt(initial, 2001);
const metadataReceipt = receipt(metadata, 200001);
verifyExecutionRegistrationRequest(initial, issuer, 2002);
verifyExecutionRegistrationReceipt(initialReceipt, initial, issuer, 2002);
verifyExecutionRegistrationRequest(metadata, issuer, 200002);
verifyExecutionRegistrationReceipt(metadataReceipt, metadata, issuer, 200002);
const value = {
	kind: "SYNTHETIC-SOURCE-TO-PLOY-METADATA-REGISTRATION-NOT-ROOT-GRANT",
	version: 2,
	issuer: executionRegistrationPublicTrust(issuer),
	initial: {
		request: initial,
		response: initialReceipt,
		verificationNow: 2002,
	},
	historicalMetadata: {
		request: metadata,
		response: metadataReceipt,
		verificationNow: 200002,
	},
	missingRealFactsOutcome:
		"DENY-before-metadata-write; no startup-enrollment or provider execution",
};
const serialized = JSON.stringify(value, null, "\t") + "\n";
if (serialized.includes("PRIVATE KEY"))
	throw new Error("Private fixture key escaped");
writeFileSync(
	new URL(
		"../packages/sandbox-core/src/execution-registration.vectors.json",
		import.meta.url,
	),
	serialized,
);
console.log(
	"Public source-to-Ploy metadata request/receipt vectors verified; no Root grant or enrollment records emitted",
);

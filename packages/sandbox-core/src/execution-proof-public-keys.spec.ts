import { generateKeyPairSync, sign } from "node:crypto";

import { expect, it } from "vitest";

import {
	executionSignedBytes,
	isCanonicalExecutionPublicKey,
	verifyExecutionSignature,
} from "./execution-authority.js";
import { executionAuthorityKeySchema } from "./execution-proof-contract.js";

function publicMetadataRejectsSecretAndOtherAlgorithms() {
	const pair = generateKeyPairSync("ed25519");
	const publicKey = pair.publicKey
		.export({ type: "spki", format: "pem" })
		.toString();
	const privateKey = pair.privateKey
		.export({ type: "pkcs8", format: "pem" })
		.toString();
	const ec = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
	const rsa = generateKeyPairSync("rsa", { modulusLength: 1024 });
	const record = {
		issuerId: "issuer",
		issuerRevision: 1,
		keyId: "key",
		keyRevision: 1,
		registryRevision: 1,
		role: "platform-request",
		publicKey,
		backendDeploymentId: "deployment",
		organizationId: "organization",
		projectId: "project",
		delegationHash: "a".repeat(64),
		status: "active",
	};
	expect(executionAuthorityKeySchema.safeParse(record).success).toBe(true);
	const invalid = [
		privateKey,
		ec.publicKey.export({ type: "spki", format: "pem" }).toString(),
		rsa.publicKey.export({ type: "spki", format: "pem" }).toString(),
		publicKey.replaceAll("\n", "\r\n"),
		publicKey.trimEnd(),
		" " + publicKey,
		publicKey + "trailing-data",
	];
	for (const value of invalid) {
		expect(isCanonicalExecutionPublicKey(value)).toBe(false);
		expect(
			executionAuthorityKeySchema.safeParse({ ...record, publicKey: value })
				.success,
		).toBe(false);
	}
	const body = { fixture: "public-key-format-only" };
	const signature = sign(
		null,
		executionSignedBytes(body),
		pair.privateKey,
	).toString("base64url");
	expect(verifyExecutionSignature(body, signature, publicKey)).toBe(true);
	expect(verifyExecutionSignature(body, signature, privateKey)).toBe(false);
}
it(
	"accepts only canonical Ed25519 SPKI PUBLIC PEM in public records and verification",
	publicMetadataRejectsSecretAndOtherAlgorithms,
);

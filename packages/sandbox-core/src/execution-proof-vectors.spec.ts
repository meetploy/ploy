import { readFileSync } from "node:fs";

import { expect, it } from "vitest";

import {
	executionProofRequestSchema,
	executionReadyPublicationRequestSchema,
	executionRawReadyAckSchema,
	verifyPlatformExecutionProofRequest,
	verifyExecutionProofResponse,
	verifyExecutionReadyPublication,
	verifyExecutionReadyPublicationResponse,
} from "./index.js";

import type { ExecutionProofVerificationContext } from "./execution-proof-auth.js";

function vectors() {
	return JSON.parse(
		readFileSync(
			new URL("./execution-proof.vectors.json", import.meta.url),
			"utf8",
		),
	) as {
		context: ExecutionProofVerificationContext;
		verificationNow: number;
		rawAck: unknown;
		requests: Record<"initial" | "recovery" | "current" | "load", unknown>;
		responses: Record<"initial" | "recovery" | "current" | "load", unknown>;
		publication: unknown;
		publicationResponse: unknown;
		negativeVectors: {
			zeroProducerReady: { candidate: unknown };
			recomputedFirstClaim: {
				candidateHash: string;
				requiredStoredFirstHash: string;
			};
			recomputedFirstRawAck: {
				candidateHash: string;
				requiredStoredFirstHash: string;
			};
		};
	};
}
function validPublicWireFrames() {
	const value = vectors();
	for (const key of ["initial", "recovery", "current", "load"] as const) {
		const request = executionProofRequestSchema.parse(value.requests[key]);
		verifyPlatformExecutionProofRequest(
			request,
			value.context,
			value.verificationNow,
		);
		verifyExecutionProofResponse(
			value.responses[key],
			request,
			value.context,
			value.verificationNow,
		);
	}
	const publication = executionReadyPublicationRequestSchema.parse(
		value.publication,
	);
	verifyExecutionReadyPublication(
		publication,
		value.context,
		value.verificationNow,
	);
	verifyExecutionReadyPublicationResponse(
		value.publicationResponse,
		publication,
		value.context,
		value.verificationNow,
	);
	expect(JSON.stringify(value)).not.toContain("PRIVATE KEY");
}
function invalidAckBoundaries() {
	const value = vectors();
	expect(executionRawReadyAckSchema.parse(value.rawAck).status).toBe(
		"pending-publication",
	);
	expect(() =>
		executionRawReadyAckSchema.parse(
			value.negativeVectors.zeroProducerReady.candidate,
		),
	).toThrow();
	expect(value.negativeVectors.recomputedFirstClaim.candidateHash).not.toBe(
		value.negativeVectors.recomputedFirstClaim.requiredStoredFirstHash,
	);
	expect(value.negativeVectors.recomputedFirstRawAck.candidateHash).not.toBe(
		value.negativeVectors.recomputedFirstRawAck.requiredStoredFirstHash,
	);
}
it(
	"verifies actual shared strict signed request/response/publication wire goldens",
	validPublicWireFrames,
);
it(
	"rejects zero-producer ready and exposes immutable-CAS duplicate overwrite negatives",
	invalidAckBoundaries,
);

import { createHash, verify } from "node:crypto";
import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { executionSignedBytes } from "./execution-authority.js";
import {
	executionBootstrapStateRequestHash,
	verifyExecutionBootstrapStateReply,
	verifyExecutionBootstrapStateRequest,
} from "./execution-bootstrap-state.js";

import type {
	ExecutionBootstrapStateReply,
	ExecutionBootstrapStateRequest,
	ExecutionBootstrapCommittedState,
} from "./execution-bootstrap-state.js";
import type { ExecutionRegistrationPublicTrust } from "./execution-registration.js";

const v = JSON.parse(
	readFileSync(
		new URL("./execution-bootstrap-state.vectors.json", import.meta.url),
		"utf8",
	),
) as {
	request: ExecutionBootstrapStateRequest;
	reply: ExecutionBootstrapStateReply;
	expected: ExecutionBootstrapCommittedState;
	trust: ExecutionRegistrationPublicTrust;
	now: number;
	requestHashPreimageCanonical: string;
	requestUnsignedCanonical: string;
	replyUnsignedCanonical: string;
	requestCanonical: string;
	replyCanonical: string;
};
function bootstrapVectors() {
	it("exact full request hash and canonical signatures independently match Node crypto", () => {
		expect(
			createHash("sha256").update(v.requestHashPreimageCanonical).digest("hex"),
		).toBe(v.request.requestHash);
		expect(executionBootstrapStateRequestHash(v.request)).toBe(
			v.request.requestHash,
		);
		for (const [role, bytes, signature] of [
			["backend-response", v.requestUnsignedCanonical, v.request.signature],
			["controller-evidence", v.replyUnsignedCanonical, v.reply.signature],
		]) {
			const key = v.trust.keys.find((k) => k.role === role)!;
			expect(
				verify(
					null,
					Buffer.from(bytes),
					key.publicKey,
					Buffer.from(signature, "base64url"),
				),
			).toBe(true);
		}
		expect(executionSignedBytes(v.request).toString("utf8")).toBe(
			v.requestCanonical,
		);
		expect(executionSignedBytes(v.reply).toString("utf8")).toBe(
			v.replyCanonical,
		);
		expect(
			verifyExecutionBootstrapStateRequest(v.requestCanonical, v.trust, v.now),
		).toEqual(v.request);
		expect(
			verifyExecutionBootstrapStateReply(
				v.replyCanonical,
				v.request,
				v.trust,
				v.expected,
				v.now,
			),
		).toEqual(v.reply);
	});
	it("READ expiry, original assertion provenance and original claim remain independent pins", () => {
		expect(() =>
			verifyExecutionBootstrapStateReply(
				v.reply,
				v.request,
				v.trust,
				{ ...v.expected, executionAssertionHash: "e".repeat(64) },
				v.now,
			),
		).toThrow();
		expect(() =>
			verifyExecutionBootstrapStateReply(
				v.reply,
				v.request,
				v.trust,
				v.expected,
				v.request.expiresAt,
			),
		).toThrow();
		expect(v.reply.bootstrap.controlRequestHash).not.toBe(
			v.request.requestHash,
		);
	});
}
describe("PUBLIC SYNTHETIC bootstrap-state cross-goldens", bootstrapVectors);

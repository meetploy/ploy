import { createHash, verify } from "node:crypto";
import { readFileSync } from "node:fs";

import { expect, it } from "vitest";

import { executionSignedBytes } from "./execution-authority.js";
import {
	executionControlRequestBytes,
	executionControlRequestHash,
	verifyExecutionControlRequest,
} from "./execution-control.js";

import type {
	ExecutionControlRequest,
	ExecutionControlVerificationContext,
} from "./execution-control.js";

const raw = readFileSync(
	new URL("./execution-control.vectors.json", import.meta.url),
	"utf8",
);
const vector = JSON.parse(raw) as {
	kind: string;
	verificationNow: number;
	vectors: {
		action: string;
		request: ExecutionControlRequest;
		expected: ExecutionControlVerificationContext;
		requestHashPreimageBase64: string;
		unsignedAssertionJcsBase64: string;
	}[];
	canonicalProbe: { input: unknown; bytesBase64: string; sha256: string };
};

it.each(vector.vectors)(
	"matches independent canonical bytes, raw Ed25519 and expected metadata for $action",
	(item) => {
		const request = verifyExecutionControlRequest(
			item.request,
			item.expected,
			vector.verificationNow,
		);
		const bytes = Buffer.from(item.requestHashPreimageBase64, "base64");
		expect(executionControlRequestBytes(request)).toEqual(bytes);
		expect(executionControlRequestHash(request)).toBe(
			createHash("sha256").update(bytes).digest("hex"),
		);
		const preimage = JSON.parse(bytes.toString("utf8")) as Record<
			string,
			unknown
		>;
		expect(Object.keys(preimage).sort()).toEqual([
			"action",
			"authorityClass",
			"businessBody",
			"domain",
		]);
		expect(preimage.domain).toBe("ploy-execution:execution-control-request:v2");
		const { signature, ...unsignedAssertion } = request.assertion;
		const signedBytes = Buffer.from(item.unsignedAssertionJcsBase64, "base64");
		expect(executionSignedBytes(unsignedAssertion)).toEqual(signedBytes);
		const key = item.expected.trust.keys.find(
			(record) => record.role === "backend-response",
		)!;
		expect(
			verify(
				null,
				signedBytes,
				key.publicKey,
				Buffer.from(signature, "base64url"),
			),
		).toBe(true);
	},
);

it("pins actual RFC8785 UTF16 property ordering independently of an allowed ASCII wire field set", () => {
	const expected = Buffer.from(vector.canonicalProbe.bytesBase64, "base64");
	expect(executionSignedBytes(vector.canonicalProbe.input)).toEqual(expected);
	expect(createHash("sha256").update(expected).digest("hex")).toBe(
		vector.canonicalProbe.sha256,
	);
	expect(expected.toString("utf8")).toBe('{"\\r":1,"€":0,"😀":2,"":3}');
});

it("contains all five synthetic RECOVERY-only shapes without private keys or a transport/readiness claim", () => {
	expect(vector.kind).toBe(
		"PUBLIC-SYNTHETIC-RECOVERY-CONTROL-VECTORS-NOT-TRUST-ENROLLMENT",
	);
	expect(vector.vectors.map((item) => item.action)).toEqual([
		"bootstrap-pinned",
		"transfer-chunk",
		"restore",
		"install-current-auth",
		"start-restored",
	]);
	expect(raw).not.toContain("PRIVATE KEY");
	expect(raw).not.toContain("requestPrivateKeyRef");
});

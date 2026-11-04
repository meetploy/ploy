import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";

import { executionSignedBytes } from "../packages/sandbox-core/src/execution-authority.js";
import {
	executionControlRequestBytes,
	verifyExecutionControlRequest,
} from "../packages/sandbox-core/src/execution-control.js";
import { executionControlFixture } from "../packages/sandbox-core/src/testing/execution-control.fixture.js";

import type { ExecutionAssertion } from "../packages/sandbox-core/src/execution-control.js";

const actions: ExecutionAssertion["action"][] = [
	"bootstrap-pinned",
	"transfer-chunk",
	"restore",
	"install-current-auth",
	"start-restored",
];
const vectors = actions.map((action) => {
	const f = executionControlFixture(action);
	verifyExecutionControlRequest(f.request, f.context, f.now);
	const { signature: _signature, ...unsignedAssertion } = f.request.assertion;
	return {
		action,
		request: f.request,
		expected: f.context,
		requestHashPreimageBase64: executionControlRequestBytes(f.request).toString(
			"base64",
		),
		unsignedAssertionJcsBase64:
			executionSignedBytes(unsignedAssertion).toString("base64"),
	};
});
const canonicalProbe = { "€": 0, "\r": 1, "😀": 2, "\uE000": 3 };
const canonicalProbeBytes = executionSignedBytes(canonicalProbe);
const value = {
	kind: "PUBLIC-SYNTHETIC-RECOVERY-CONTROL-VECTORS-NOT-TRUST-ENROLLMENT",
	version: 2,
	verificationNow: 2200,
	limitations:
		"Pure schema/signature/current-trusted-context verification only. No pin exchange, nonce claim, Root command, auth format, initial bootstrap, real archive, envelope resolver, erasure or live capability.",
	vectors,
	canonicalProbe: {
		input: canonicalProbe,
		bytesBase64: canonicalProbeBytes.toString("base64"),
		sha256: createHash("sha256").update(canonicalProbeBytes).digest("hex"),
	},
};
writeFileSync(
	new URL(
		"../packages/sandbox-core/src/execution-control.vectors.json",
		import.meta.url,
	),
	JSON.stringify(value, null, 2) + "\n",
);
console.log(
	`Generated ${vectors.length} PUBLIC SYNTHETIC recovery-only control vectors; no enrollment or transport`,
);

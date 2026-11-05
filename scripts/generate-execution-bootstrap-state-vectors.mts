import { writeFileSync } from "node:fs";
import { executionSignedBytes } from "../packages/sandbox-core/src/execution-authority.js";
import { executionBootstrapStateFixture } from "../packages/sandbox-core/src/testing/execution-bootstrap-state.fixture.js";
const f = executionBootstrapStateFixture();
const {
	signature: requestSignature,
	requestHash,
	...requestHashBody
} = f.request;
const { signature: _requestSignature, ...requestSignedBody } = f.request;
const { signature: replySignature, ...replySignedBody } = f.reply;
const value = {
	kind: "PUBLIC SYNTHETIC ONLY: NOT genuine committed Root facts, current rows or Source ACK",
	version: 2,
	trust: f.trust,
	request: f.request,
	reply: f.reply,
	expected: f.expected,
	now: f.now,
	requestHash,
	requestHashPreimageCanonical: executionSignedBytes({
		domain: "ploy-execution:execution-bootstrap-state-request:v2",
		value: requestHashBody,
	}).toString("utf8"),
	requestUnsignedCanonical:
		executionSignedBytes(requestSignedBody).toString("utf8"),
	requestCanonical: executionSignedBytes(f.request).toString("utf8"),
	requestSignature,
	replyUnsignedCanonical:
		executionSignedBytes(replySignedBody).toString("utf8"),
	replyCanonical: executionSignedBytes(f.reply).toString("utf8"),
	replySignature,
};
writeFileSync(
	new URL(
		"../packages/sandbox-core/src/execution-bootstrap-state.vectors.json",
		import.meta.url,
	),
	`${JSON.stringify(value, null, 2)}
`,
);

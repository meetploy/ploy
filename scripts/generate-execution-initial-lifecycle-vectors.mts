import { writeFileSync } from "node:fs";
import { executionSignedBytes } from "../packages/sandbox-core/src/execution-authority.js";
import { executionInitialLifecycleRequestHash } from "../packages/sandbox-core/src/execution-initial-lifecycle.js";
import { initialLifecycleFixture } from "../packages/sandbox-core/src/testing/execution-initial-lifecycle.fixture.js";
const f = initialLifecycleFixture();
const selections = [
	["describe", false],
	["provision", false],
	["start", false],
	["read", false],
	["stop", false],
	["read", true],
	["stop", true],
] as const;
const cases = [
	...selections.map(([action, preStart]) => {
		const request = f.request(action, preStart),
			response = f.reply(request);
		const { signature: _signature, ...unsigned } = request;
		return {
			name: `${action}${preStart ? "-pre-start" : ""}`,
			request,
			response,
			expected: f.expected(preStart),
			requestHash: executionInitialLifecycleRequestHash(request),
			canonicalUnsignedRequest: executionSignedBytes(unsigned).toString("utf8"),
			carrier:
				action === "start" ? { request, config: f.configBytes } : { request },
		};
	}),
	absentVector("read", "not-started"),
	absentVector("read", "teardown-confirmed"),
	absentVector("stop", "teardown-confirmed"),
];
writeFileSync(
	new URL(
		"../packages/sandbox-core/src/execution-initial-lifecycle.vectors.json",
		import.meta.url,
	),
	JSON.stringify(
		{
			warning:
				"PUBLIC SYNTHETIC independent cases; NEVER enroll keys or use as provider/Root outcome or an actual effect sequence",
			version: 1,
			configExpected: f.configExpected,
			cases,
		},
		null,
		2,
	) + "\n",
);
function absentVector(
	action: "read" | "stop",
	absentStart: "not-started" | "teardown-confirmed",
) {
	const request = f.request(action),
		response = f.replyAbsentStart(request, absentStart);
	const { signature: _signature, ...unsigned } = request;
	return {
		name: `${action}-${absentStart}-absent-start`,
		absentStart,
		request,
		response,
		expected: f.expected(),
		requestHash: executionInitialLifecycleRequestHash(request),
		canonicalUnsignedRequest: executionSignedBytes(unsigned).toString("utf8"),
		carrier: { request },
	};
}

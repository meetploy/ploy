import { writeFileSync } from "node:fs";
import { executionInitialStateRequestHash } from "../packages/sandbox-core/src/execution-initial-state.js";
import { initialStateFixture } from "../packages/sandbox-core/src/testing/execution-initial-state.fixture.js";
const cases = (
	[
		["provision", "registered"],
		["start", "starting"],
		["start", "launched"],
	] as const
).map(([intent, phase]) => {
	const f = initialStateFixture(intent, phase);
	return {
		name: `${intent}-${phase}`,
		request: f.request,
		response: f.response,
		expected: f.expected,
		requestHash: executionInitialStateRequestHash(f.request),
	};
});
writeFileSync(
	new URL(
		"../packages/sandbox-core/src/execution-initial-state.vectors.json",
		import.meta.url,
	),
	JSON.stringify(
		{
			warning:
				"PUBLIC SYNTHETIC independent read metadata; NEVER enroll keys or treat facts as permission/current DB proof",
			version: 1,
			cases,
		},
		null,
		2,
	) + "\n",
);

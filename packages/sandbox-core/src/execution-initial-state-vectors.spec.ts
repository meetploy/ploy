import { readFileSync } from "node:fs";

import { expect, test } from "vitest";

import {
	executionInitialStateRequestHash,
	verifyExecutionInitialStateRequest,
	verifyExecutionInitialStateResponse,
} from "./execution-initial-state.js";
import { initialStateFixture } from "./testing/execution-initial-state.fixture.js";

import type {
	ExecutionInitialStateRequest,
	ExecutionInitialStateResponse,
	ExecutionInitialStateExpected,
} from "./execution-initial-state.js";

function vectorTests() {
	const data = JSON.parse(
		readFileSync(
			new URL("./execution-initial-state.vectors.json", import.meta.url),
			"utf8",
		),
	);
	test.each(
		data.cases as Array<{
			name: string;
			request: ExecutionInitialStateRequest;
			response: ExecutionInitialStateResponse;
			expected: ExecutionInitialStateExpected;
			requestHash: string;
		}>,
	)("public CURRENT INITIAL golden $name", (vector) => {
		expect(
			verifyExecutionInitialStateRequest(vector.request, vector.expected),
		).toEqual(vector.request);
		expect(
			verifyExecutionInitialStateResponse(
				vector.response,
				vector.request,
				vector.expected,
			),
		).toEqual(vector.response);
		expect(executionInitialStateRequestHash(vector.request)).toBe(
			vector.requestHash,
		);
		const f = initialStateFixture(
			vector.request.intent,
			vector.response.facts.phase,
		);
		expect(f.request).toEqual(vector.request);
		expect(f.response).toEqual(vector.response);
	});
}
vectorTests();

import { readFileSync } from "node:fs";

import { expect, test } from "vitest";

import { executionSignedBytes } from "./execution-authority.js";
import {
	executionInitialLifecycleRequestHash,
	parseExecutionInitialLifecycleCarrier,
	verifyExecutionInitialLifecycleRequest,
	verifyExecutionInitialLifecycleResponse,
} from "./execution-initial-lifecycle.js";
import { initialLifecycleFixture } from "./testing/execution-initial-lifecycle.fixture.js";

import type {
	ExecutionInitialLifecycleRequest,
	ExecutionInitialLifecycleResponse,
	ExecutionInitialLifecycleExpected,
} from "./execution-initial-lifecycle.js";

function vectorTests() {
	const vectors = JSON.parse(
		readFileSync(
			new URL("./execution-initial-lifecycle.vectors.json", import.meta.url),
			"utf8",
		),
	);
	test.each(
		vectors.cases as Array<{
			name: string;
			request: ExecutionInitialLifecycleRequest;
			response: ExecutionInitialLifecycleResponse;
			expected: ExecutionInitialLifecycleExpected;
			requestHash: string;
			canonicalUnsignedRequest: string;
			carrier: unknown;
			absentStart?: "not-started" | "teardown-confirmed";
		}>,
	)(
		"independent public golden $name authenticates exact canonical bytes and hash",
		(vector) => {
			expect(
				verifyExecutionInitialLifecycleRequest(vector.request, vector.expected),
			).toEqual(vector.request);
			expect(
				verifyExecutionInitialLifecycleResponse(
					vector.response,
					vector.request,
					vector.expected,
				),
			).toEqual(vector.response);
			expect(executionInitialLifecycleRequestHash(vector.request)).toBe(
				vector.requestHash,
			);
			const { signature: _signature, ...body } = vector.request;
			expect(executionSignedBytes(body).toString("utf8")).toBe(
				vector.canonicalUnsignedRequest,
			);
			expect(
				parseExecutionInitialLifecycleCarrier(
					vector.carrier,
					vectors.configExpected,
				),
			).toEqual(vector.carrier);
			const f = initialLifecycleFixture(),
				request = f.request(
					vector.request.action,
					vector.name.endsWith("-pre-start"),
				);
			expect(request).toEqual(vector.request);
			expect(
				vector.absentStart
					? f.replyAbsentStart(request, vector.absentStart)
					: f.reply(request),
			).toEqual(vector.response);
		},
	);
}
vectorTests();

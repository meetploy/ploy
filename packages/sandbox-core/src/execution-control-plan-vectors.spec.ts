import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { executionSignedBytes } from "./execution-authority.js";
import {
	executionControlPlanHash,
	executionControlPlanRequestHash,
	executionControlPlanSemanticHash,
	verifyExecutionControlPlanRequest,
	verifyExecutionControlPlanReply,
} from "./execution-control-plan.js";

import type {
	ExecutionControlPlanRequest,
	ExecutionControlPlanReply,
} from "./execution-control-plan.js";
import type { ExecutionRegistrationPublicTrust } from "./execution-registration.js";

interface Vector {
	action: string;
	request: ExecutionControlPlanRequest;
	response: ExecutionControlPlanReply;
	trust: ExecutionRegistrationPublicTrust;
	requestCanonical: string;
	responseCanonical: string;
}
function controlPlanVectorTests() {
	for (const name of [
		"execution-control-plan.vectors.json",
		"execution-control-plan.source-vectors.json",
	]) {
		const fixture = JSON.parse(
			readFileSync(new URL(name, import.meta.url), "utf8"),
		) as { vectors: Vector[] };
		it(`${name} has all five recovery-only actions`, () =>
			expect(new Set(fixture.vectors.map((v) => v.action))).toEqual(
				new Set([
					"bootstrap-pinned",
					"transfer-chunk",
					"restore",
					"install-current-auth",
					"start-restored",
				]),
			));
		it.each(fixture.vectors)(
			`${name}: independently verifies $action canonical bytes, both signatures and all three hashes`,
			(v) => {
				const now = Math.max(v.request.issuedAt, v.response.issuedAt);
				expect(executionSignedBytes(v.request).toString("utf8")).toBe(
					v.requestCanonical,
				);
				expect(executionSignedBytes(v.response).toString("utf8")).toBe(
					v.responseCanonical,
				);
				expect(executionControlPlanRequestHash(v.request)).toBe(
					v.request.requestHash,
				);
				expect(
					executionControlPlanSemanticHash(v.request, v.response.businessBody),
				).toBe(v.request.controlRequestHash);
				expect(executionControlPlanHash(v.response)).toBe(v.response.planHash);
				expect(
					verifyExecutionControlPlanRequest(v.requestCanonical, v.trust, now),
				).toEqual(v.request);
				expect(
					verifyExecutionControlPlanReply(
						v.responseCanonical,
						v.request,
						v.trust,
						now,
					),
				).toEqual(v.response);
			},
		);
	}
}
describe(
	"independent PUBLIC SYNTHETIC Ploy and Source control plan goldens",
	controlPlanVectorTests,
);

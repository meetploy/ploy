import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { executionSignedBytes } from "./execution-authority.js";
import {
	reconstructExecutionControlPlanReply,
	verifyExecutionControlUseBundle,
} from "./execution-control-use.js";

import type { ExecutionControlPlanReply } from "./execution-control-plan.js";
import type {
	ExecutionControlUseBundle,
	ExecutionControlUseRequest,
} from "./execution-control-use.js";
import type { ExecutionControlRequest } from "./execution-control.js";
import type { ExecutionRegistrationPublicTrust } from "./execution-registration.js";

interface Vector {
	action: string;
	request: ExecutionControlUseRequest;
	bundle: ExecutionControlUseBundle;
	heldRequest: ExecutionControlRequest;
	trust: ExecutionRegistrationPublicTrust;
	fullPlanReply: ExecutionControlPlanReply;
	metadataCanonical: string;
	sourceCanonical: string;
}
const fixture = JSON.parse(
	readFileSync(
		new URL("./execution-control-use.vectors.json", import.meta.url),
		"utf8",
	),
) as { vectors: Vector[] };
function useVectorTests() {
	it("covers exactly the five fixed actions", () =>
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
		"$action canonical metadata and reconstructed Source signature preimage stay exact",
		(v) => {
			expect(executionSignedBytes(v.bundle).toString("utf8")).toBe(
				v.metadataCanonical,
			);
			expect(
				executionSignedBytes(
					reconstructExecutionControlPlanReply(
						v.bundle.planReplyProjection,
						v.heldRequest,
					),
				).toString("utf8"),
			).toBe(v.sourceCanonical);
			expect(
				reconstructExecutionControlPlanReply(
					v.bundle.planReplyProjection,
					v.heldRequest,
				),
			).toEqual(v.fullPlanReply);
			expect(
				verifyExecutionControlUseBundle(
					v.metadataCanonical,
					v.request,
					v.heldRequest,
					v.trust,
					v.bundle.claimUse.observedAt,
				),
			).toEqual(v.bundle);
			expect(v.metadataCanonical.includes('"businessBody"')).toBe(false);
			expect(v.metadataCanonical.includes('"chunkBase64"')).toBe(false);
		},
	);
}
describe(
	"PUBLIC SYNTHETIC body-free use vectors; private sidecars are not wire messages",
	useVectorTests,
);

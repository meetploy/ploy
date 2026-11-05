import { describe, expect, it, vi } from "vitest";

import { claimExecutionControl } from "./execution-control-receiver.js";
import {
	assertExecutionWorkspaceRecoveryBinding,
	executionAttemptRecordSchema,
} from "./execution-ledger.js";
import { issueExecutionRootSnapshot } from "./execution-root-snapshot-service.js";
import { executionControlReceiverFixture } from "./testing/execution-control-receiver.fixture.js";
import { executionWorkspaceReservationFixture } from "./testing/execution-workspace-reservation.fixture.js";

function workspaceGuardTests() {
	it("old recovery metadata remains readable but cannot become a Root snapshot/effect grant", async () => {
		const f = executionControlReceiverFixture();
		await claimExecutionControl(f.request, f.options);
		f.transport.mockClear();
		const signers = vi.fn(async () => null);
		const pin = {
			...f.request.assertion.pin,
			attemptCasRevision: f.attempt().casRevision,
		};
		await expect(
			issueExecutionRootSnapshot(
				{
					version: 2,
					purpose: "execution-recovery",
					audience: "ploy:execution-control:v1",
					pin,
					controlRequestHash: f.request.assertion.requestHash,
					nonce: Buffer.alloc(32, 7).toString("base64url"),
					issuedAt: 2200,
					expiresAt: 2450,
				},
				{
					store: f.options.store,
					clock: f.options.clock,
					transport: f.transport,
					loadSigners: signers,
				},
			),
		).rejects.toThrow("EXECUTION_WORKSPACE_BINDING_REQUIRED");
		expect(signers).not.toHaveBeenCalled();
		expect(f.transport).not.toHaveBeenCalled();
		expect(executionAttemptRecordSchema.safeParse(f.attempt()).success).toBe(
			true,
		);
		expect(() => assertExecutionWorkspaceRecoveryBinding(f.attempt())).toThrow(
			"EXECUTION_WORKSPACE_BINDING_REQUIRED",
		);
	});
	it("initial V2 rows remain unchanged and do not require a recovery marker", () => {
		const f = executionWorkspaceReservationFixture();
		expect(() =>
			assertExecutionWorkspaceRecoveryBinding(f.previous),
		).not.toThrow();
	});
}
describe(
	"negative workspace provenance guards, never authority from historical metadata",
	workspaceGuardTests,
);

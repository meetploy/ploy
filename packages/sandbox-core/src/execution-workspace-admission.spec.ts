import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
	deriveInitialExecutionAdmission,
	deriveRecoveryExecutionAdmission,
	executionRecoveryAdmissionDescriptorSchema,
} from "./execution-admission.js";
import {
	executionSignedBytes,
	executionCanonicalHash,
} from "./execution-authority.js";
import {
	deriveWorkspaceRecoveryExecutionAdmission,
	executionWorkspaceRecoveryAdmissionDescriptorSchema,
	EXECUTION_WORKSPACE_RECOVERY_RESERVATION_DOMAIN,
} from "./execution-workspace-admission.js";

import type { ExecutionRecoveryAdmissionDescriptor } from "./execution-admission.js";

const vector = JSON.parse(
	readFileSync(
		new URL("./execution-admission.vectors.json", import.meta.url),
		"utf8",
	),
) as {
	initial: { input: unknown; expected: unknown };
	recovery: {
		input: ExecutionRecoveryAdmissionDescriptor;
		expected: ReturnType<typeof deriveRecoveryExecutionAdmission>;
	};
};
function fixture() {
	const workspaceContentHash = createHash("sha256")
		.update("PUBLIC SYNTHETIC EDITED WORKSPACE V3")
		.digest("hex");
	return {
		...structuredClone(vector.recovery.input),
		schemaVersion: 3 as const,
		workspaceContentHash,
	};
}
function workspaceAdmissionTests() {
	it("preserves both old V2 public vectors and strict schema unchanged", () => {
		expect(deriveInitialExecutionAdmission(vector.initial.input)).toEqual(
			vector.initial.expected,
		);
		expect(deriveRecoveryExecutionAdmission(vector.recovery.input)).toEqual(
			vector.recovery.expected,
		);
		expect(
			executionRecoveryAdmissionDescriptorSchema.safeParse(fixture()).success,
		).toBe(false);
	});
	it("binds explicit captured workspace separately from legacy request fingerprint and parent hash", () => {
		const input = fixture(),
			result = deriveWorkspaceRecoveryExecutionAdmission(JSON.stringify(input)),
			initial = deriveInitialExecutionAdmission(input.initial);
		expect(
			new Set([
				input.workspaceContentHash,
				initial.subject.contentHash,
				initial.parentContentHash,
			]).size,
		).toBe(3);
		expect(result.subject.contentHash).toBe(input.workspaceContentHash);
		expect(result.parentContentHash).toBe(initial.parentContentHash);
		expect(result.allocationId).toBe(initial.allocationId);
		expect(result.subject.executionExpiresAt).toBe(
			initial.subject.executionExpiresAt,
		);
		expect(result.descriptor.initial).toEqual(input.initial);
	});
	it("uses the explicit V3 reservation domain and exact old inputs plus workspace hash", () => {
		const d = fixture(),
			result = deriveWorkspaceRecoveryExecutionAdmission(d),
			initial = deriveInitialExecutionAdmission(d.initial);
		const value = {
			allocationId: initial.allocationId,
			parentContentHash: initial.parentContentHash,
			parentContentRevision: d.initial.parentContentRevision,
			resumeRecordId: d.resumeRecordId,
			storedLegacyResumeRequestHash: d.storedLegacyResumeRequestHash,
			committedRecoveryReceiptId: d.committedRecoveryReceiptId,
			proposed: d.proposed,
			predecessor: d.predecessor,
			funding: d.funding,
			backupBindingHash: d.backupBindingHash,
			savedSessionIdHash: d.savedSessionIdHash,
			workspaceContentHash: d.workspaceContentHash,
		};
		expect(result.reservationIntentHash).toBe(
			createHash("sha256")
				.update(
					executionSignedBytes({
						domain: EXECUTION_WORKSPACE_RECOVERY_RESERVATION_DOMAIN,
						value,
					}),
				)
				.digest("hex"),
		);
		expect(result.reservationIntentHash).not.toBe(
			executionCanonicalHash("recovery-reservation-intent", value),
		);
	});
	it("cannot convert a V2 subject into V3 even when workspace and legacy hashes coincide", () => {
		const input = fixture();
		input.workspaceContentHash =
			vector.recovery.input.initial.original.storedLegacyCreateRequestHash;
		const next = deriveWorkspaceRecoveryExecutionAdmission(input),
			old = deriveRecoveryExecutionAdmission(vector.recovery.input);
		expect(next.subject.contentHash).toBe(old.subject.contentHash);
		expect(next.subject.reservationIntentHash).not.toBe(
			old.subject.reservationIntentHash,
		);
		expect(executionSignedBytes(next.subject)).not.toEqual(
			executionSignedBytes(old.subject),
		);
		expect(() =>
			deriveWorkspaceRecoveryExecutionAdmission(vector.recovery.input),
		).toThrow("EXECUTION_WORKSPACE_ADMISSION_INVALID");
	});
	it("changed capture updates only the new recovery commitment and subject content, not parent/allocation", () => {
		const input = fixture(),
			before = deriveWorkspaceRecoveryExecutionAdmission(input),
			after = deriveWorkspaceRecoveryExecutionAdmission({
				...input,
				workspaceContentHash: "e".repeat(64),
			});
		expect(after.reservationIntentHash).not.toBe(before.reservationIntentHash);
		expect(after.subject.contentHash).not.toBe(before.subject.contentHash);
		expect(after.parentContentHash).toBe(before.parentContentHash);
		expect(after.allocationId).toBe(before.allocationId);
	});
	it.each([
		"storedLegacyResumeRequestHash",
		"committedRecoveryReceiptId",
		"backupBindingHash",
		"savedSessionIdHash",
	])("binds actual %s without aliasing it to workspace content", (field) => {
		const input = fixture(),
			before = deriveWorkspaceRecoveryExecutionAdmission(input),
			after = deriveWorkspaceRecoveryExecutionAdmission({
				...input,
				[field]: field.includes("Hash") ? "d".repeat(64) : "other-receipt",
			});
		expect(after.reservationIntentHash).not.toBe(before.reservationIntentHash);
		expect(after.subject.contentHash).toBe(input.workspaceContentHash);
	});
	it.each([
		"credentialBindingHash",
		"expectedStageReceiptId",
		"callback",
		"body",
	])("rejects unrelated privileged metadata %s", (key) => {
		expect(() =>
			deriveWorkspaceRecoveryExecutionAdmission({
				...fixture(),
				[key]: "not-authority",
			}),
		).toThrow("EXECUTION_WORKSPACE_ADMISSION_INVALID");
	});
	it.each(["workspaceContentHash", "initial"])(
		"never fills missing %s from old admission aliases",
		(key) => {
			const input = Object.fromEntries(
				Object.entries(fixture()).filter(([name]) => name !== key),
			);
			expect(() => deriveWorkspaceRecoveryExecutionAdmission(input)).toThrow(
				"EXECUTION_WORKSPACE_ADMISSION_INVALID",
			);
		},
	);
	it("retains exact predecessor, funding, epoch and boot refinements", () => {
		const input = fixture();
		for (const changed of [
			{
				...input,
				proposed: { ...input.proposed, epoch: input.predecessor.epoch },
			},
			{
				...input,
				proposed: {
					...input.proposed,
					reservedBootId: input.predecessor.bootId,
				},
			},
			{ ...input, funding: { ...input.funding, heldTurn: true } },
			{ ...input, funding: { ...input.funding, tenantId: "different-tenant" } },
		]) {
			expect(
				executionWorkspaceRecoveryAdmissionDescriptorSchema.safeParse(changed)
					.success,
			).toBe(false);
		}
	});
	it("rejects duplicate raw JSON and executable accessors before projection", () => {
		const input = fixture(),
			raw = JSON.stringify(input).replace(
				'"schemaVersion":3',
				'"schemaVersion":3,"schemaVersion":3',
			);
		expect(() => deriveWorkspaceRecoveryExecutionAdmission(raw)).toThrow(
			"EXECUTION_WORKSPACE_ADMISSION_INVALID",
		);
		const getter = viGetter();
		expect(() =>
			deriveWorkspaceRecoveryExecutionAdmission({
				...input,
				get workspaceContentHash() {
					return getter.read();
				},
			}),
		).toThrow("EXECUTION_WORKSPACE_ADMISSION_INVALID");
		expect(getter.called()).toBe(false);
	});
}
function viGetter() {
	let called = false;
	return {
		read: () => {
			called = true;
			return "a".repeat(64);
		},
		called: () => called,
	};
}
describe(
	"unexported pure explicit workspace recovery V3; never admission authority",
	workspaceAdmissionTests,
);

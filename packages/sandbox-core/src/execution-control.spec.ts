import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import {
	executionCanonicalHash,
	executionSignedBytes,
} from "./execution-authority.js";
import {
	executionControlRequestBytes,
	executionControlRequestHash,
	signExecutionControlRequest,
	verifyExecutionControlRequest,
	executionBackupBindingSchema,
} from "./execution-control.js";
import { executionControlFixture } from "./testing/execution-control.fixture.js";

import type { ExecutionAssertion } from "./execution-control.js";

const actions: ExecutionAssertion["action"][] = [
	"bootstrap-pinned",
	"transfer-chunk",
	"restore",
	"install-current-auth",
	"start-restored",
];
function edit(raw: unknown, path: string, value: unknown): unknown {
	const copy = structuredClone(raw) as Record<string, unknown>;
	let target = copy;
	const keys = path.split(".");
	for (const key of keys.slice(0, -1)) {
		target = target[key] as Record<string, unknown>;
	}
	target[keys[keys.length - 1]] = value;
	return copy;
}

describe("offline recovery-only fixed controls, not a nonce claim or effect permit", () => {
	it.each(actions)(
		"signs and verifies exact strict %s against CURRENT public trust and expected business body",
		(action) => {
			const f = executionControlFixture(action);
			expect(
				verifyExecutionControlRequest(
					JSON.stringify(f.request),
					f.context,
					f.now,
				),
			).toEqual(f.request);
			expect(executionControlRequestHash(f.request)).toBe(
				f.request.assertion.requestHash,
			);
		},
	);
	it("uses the frozen FLAT business hash and rejects the generic domain/value wrapper", () => {
		const f = executionControlFixture();
		const { assertion, ...businessBody } = f.request;
		const bytes = executionSignedBytes({
			domain: "ploy-execution:execution-control-request:v2",
			action: assertion.action,
			authorityClass: "execution",
			businessBody,
		});
		expect(executionControlRequestBytes(f.request)).toEqual(bytes);
		expect(assertion.requestHash).toBe(
			createHash("sha256").update(bytes).digest("hex"),
		);
		expect(assertion.requestHash).not.toBe(
			executionCanonicalHash("execution-control-request", {
				action: assertion.action,
				authorityClass: "execution",
				businessBody,
			}),
		);
	});
	it("retains the semantic intent hash across nonce/time headers but signs those exact headers", () => {
		const f = executionControlFixture();
		const next = signExecutionControlRequest(
			{
				...f.input,
				assertion: {
					...f.input.assertion,
					issuedAt: 2100,
					expiresAt: 32100,
					nonce: Buffer.alloc(32, 2).toString("base64url"),
				},
			},
			f.privateKey,
		);
		expect(next.assertion.requestHash).toBe(f.request.assertion.requestHash);
		expect(next.assertion.signature).not.toBe(f.request.assertion.signature);
		expect(verifyExecutionControlRequest(next, f.context, f.now)).toEqual(next);
	});
	it("rejects a newly signed changed business operation instead of treating signature validity as authority", () => {
		const f = executionControlFixture();
		const changed = signExecutionControlRequest(
			edit(f.input, "body.runnerClaimHash", "f".repeat(64)),
			f.privateKey,
		);
		expect(changed.assertion.requestHash).not.toBe(
			f.request.assertion.requestHash,
		);
		expect(() =>
			verifyExecutionControlRequest(changed, f.context, f.now),
		).toThrow("EXECUTION_CONTROL_INVALID");
	});
	it.each([
		["assertion.signature", "A".repeat(86)],
		["assertion.requestHash", "0".repeat(64)],
		["assertion.allocationId", "other-allocation"],
		["assertion.attemptId", "other-attempt"],
		["assertion.epoch", 3],
		["assertion.bootId", "other-boot"],
		["assertion.rootBootId", "other-root"],
		["assertion.controllerInstanceId", "other-controller"],
		["assertion.scopeHash", "0".repeat(64)],
		["assertion.contentHash", "0".repeat(64)],
		["assertion.credentialBindingHash", "0".repeat(64)],
		["assertion.credentialAuthorizationRevision", 999],
		["assertion.issuerRevision", 999],
		["assertion.keyRevision", 999],
		["assertion.registryRevision", 999],
		["assertion.pin.attemptCasRevision", 999],
		["assertion.pin.allocationCasRevision", 999],
		["assertion.pin.ownerRevision", 999],
		["assertion.pin.repositoryAuthorizationRevision", 999],
		["assertion.pin.configurationPolicyRevision", 999],
		["assertion.pin.revocationRevision", 999],
		["assertion.pin.subject.taskOwnerId", "service-operator"],
		["assertion.pin.subject.physicalSandboxId", "other-physical"],
		["attemptReceiptId", "other-receipt"],
		["expectedStageReceiptId", "other-stage"],
		["runtimeSha256", "0".repeat(64)],
		["backupBindingHash", "0".repeat(64)],
		["body.runnerClaimHash", "0".repeat(64)],
	] as const)("rejects altered %s", (path, value) => {
		const f = executionControlFixture();
		expect(() =>
			verifyExecutionControlRequest(
				edit(f.request, path, value),
				f.context,
				f.now,
			),
		).toThrow("EXECUTION_CONTROL_INVALID");
	});
	it.each([
		"read",
		"cleanup",
		"reservation-intent",
		"backend-execution-request",
		"platform-proof-request",
		"backend-proof-response",
		"platform-execution-snapshot",
		"platform-controller-evidence",
		"terminal",
	])(
		"rejects %s cross-class substitution before any grant",
		(authorityClass) => {
			const f = executionControlFixture();
			expect(() =>
				signExecutionControlRequest(
					edit(f.input, "assertion.authorityClass", authorityClass),
					f.privateKey,
				),
			).toThrow("EXECUTION_CONTROL_INVALID");
		},
	);
	it.each([
		["assertion.purpose", "terminal"],
		["assertion.audience", "ploy:execution-read:v1"],
		["assertion.action", "erase-status"],
		["assertion.epoch", Number.MAX_SAFE_INTEGER + 1],
		["assertion.nonce", "A".repeat(42) + "B"],
		["assertion.expiresAt", 32001],
		["assertion.issuedAt", 32000],
		["assertion.shell", "SECRET_DO_NOT_ECHO"],
		["body.path", "/untrusted"],
		["body.url", "https://untrusted.invalid"],
		["body.command", "not-a-fixed-command"],
		["backupBindingHash", null],
	] as const)("rejects invalid signing input %s", (path, value) => {
		const f = executionControlFixture();
		expect(() =>
			signExecutionControlRequest(edit(f.input, path, value), f.privateKey),
		).toThrow("EXECUTION_CONTROL_INVALID");
	});
	it.each([1999, 32000, 100000, Number.NaN, Number.MAX_SAFE_INTEGER + 1])(
		"rejects expired/future/invalid verification time %s",
		(now) => {
			const f = executionControlFixture();
			expect(() =>
				verifyExecutionControlRequest(f.request, f.context, now),
			).toThrow("EXECUTION_CONTROL_INVALID");
		},
	);
	it("rejects a short-lived envelope that nevertheless extends the original deadline", () => {
		const f = executionControlFixture();
		expect(() =>
			signExecutionControlRequest(
				{
					...f.input,
					assertion: {
						...f.input.assertion,
						issuedAt: 99999,
						expiresAt: 100001,
					},
				},
				f.privateKey,
			),
		).toThrow("EXECUTION_CONTROL_INVALID");
	});
	it.each(["revoked", "platform-request", "controller-evidence"])(
		"requires a CURRENT backend-response identity, not %s",
		(mode) => {
			const f = executionControlFixture();
			const backend = f.context.trust.keys.find(
				(key) => key.role === "backend-response",
			)!;
			if (mode === "revoked") {
				backend.status = "revoked";
			} else {
				backend.role = mode as "platform-request" | "controller-evidence";
			}
			expect(() =>
				verifyExecutionControlRequest(f.request, f.context, f.now),
			).toThrow("EXECUTION_CONTROL_INVALID");
		},
	);
	it("rejects duplicate key identities and changed delegation rather than selecting a convenient signer", () => {
		const f = executionControlFixture();
		f.context.trust.keys.push(
			structuredClone(
				f.context.trust.keys.find((key) => key.role === "backend-response")!,
			),
		);
		expect(() =>
			verifyExecutionControlRequest(f.request, f.context, f.now),
		).toThrow();
		const other = executionControlFixture();
		other.context.trust.delegationHash = "0".repeat(64);
		expect(() =>
			verifyExecutionControlRequest(other.request, other.context, other.now),
		).toThrow();
	});
	it("parses duplicate-free I-JSON before Zod can discard repeated fields and sanitizes parser errors", () => {
		const f = executionControlFixture();
		const wire = JSON.stringify(f.request);
		expect(() =>
			verifyExecutionControlRequest(
				wire.replace('"version":2', '"version":2,"version":2'),
				f.context,
				f.now,
			),
		).toThrow("EXECUTION_CONTROL_INVALID");
		expect(() =>
			verifyExecutionControlRequest('{"SECRET_DO_NOT_ECHO":', f.context, f.now),
		).toThrow(/^EXECUTION_CONTROL_INVALID$/);
		expect(() =>
			signExecutionControlRequest(f.request, f.privateKey),
		).toThrow();
		expect(() =>
			signExecutionControlRequest(f.input, "not-a-private-key"),
		).toThrow(/^EXECUTION_CONTROL_INVALID$/);
	});
	it("uses Source encoded-text chunk digests, not ciphertext-byte digests", () => {
		const f = executionControlFixture("transfer-chunk");
		if (!("chunkBase64" in f.request.body)) {
			throw new Error("Missing synthetic chunk");
		}
		const chunk = f.request.body;
		expect(chunk.chunkSha256).toBe(
			createHash("sha256").update(chunk.chunkBase64, "utf8").digest("hex"),
		);
		expect(chunk.chunkSha256).not.toBe(
			createHash("sha256")
				.update(Buffer.from(chunk.chunkBase64, "base64"))
				.digest("hex"),
		);
		expect(() =>
			signExecutionControlRequest(
				edit(f.input, "body.chunkSha256", chunk.ciphertextSha256),
				f.privateKey,
			),
		).toThrow();
	});
	it.each([
		["body.index", 256],
		["body.count", 257],
		["body.index", 1],
		["body.chunkBase64", "invalid?"],
		["body.chunkBase64", "A".repeat(262148)],
	] as const)("bounds transfer %s", (path, value) => {
		const f = executionControlFixture("transfer-chunk");
		expect(() =>
			signExecutionControlRequest(edit(f.input, path, value), f.privateKey),
		).toThrow();
	});
	it.each([
		["context.lastSeq", 0],
		["context.revision", "A".repeat(40)],
		["context.ownerId", "owner.with.dot"],
		["context.extra", "untrusted"],
		["nonce", "_".repeat(16)],
		["tag", "A".repeat(24)],
	] as const)(
		"retains actual Source recovery validation for %s",
		(path, value) => {
			const f = executionControlFixture("restore");
			expect(
				executionBackupBindingSchema.safeParse(edit(f.backup, path, value))
					.success,
			).toBe(false);
		},
	);
	it("keeps backup owner/attempt/epoch/boot bound to the predecessor, not the new target", () => {
		const f = executionControlFixture("restore");
		expect(f.backup.context.ownerId).toBe(
			f.request.assertion.pin.subject.taskOwnerId,
		);
		expect(f.backup.context.attemptId).not.toBe(f.request.assertion.attemptId);
		expect(f.backup.context.epoch + 1).toBe(f.request.assertion.epoch);
		expect(f.backup.originalBootId).not.toBe(f.request.assertion.bootId);
	});
});
it.each([
	["body.backup.context.tenantId", "other-tenant"],
	["body.backup.context.ownerId", "service-operator"],
	["body.backup.context.taskId", "other-task"],
	["body.backup.context.conversationId", "other-conversation"],
	["body.backup.context.attemptId", "fixture-new-attempt"],
	["body.backup.context.epoch", 2],
	["body.backup.originalBootId", "fixture-new-boot"],
	["body.backup.context.contentHash", "0".repeat(64)],
] as const)(
	"rejects self-inconsistent restore predecessor binding %s",
	(path, value) => {
		const f = executionControlFixture("restore");
		expect(() =>
			signExecutionControlRequest(edit(f.input, path, value), f.privateKey),
		).toThrow("EXECUTION_CONTROL_INVALID");
	},
);

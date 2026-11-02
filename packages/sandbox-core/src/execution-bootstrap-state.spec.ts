import { describe, expect, it } from "vitest";

import {
	executionBootstrapStateRequestHash,
	signExecutionBootstrapStateRequest,
	signExecutionBootstrapStateReply,
	verifyExecutionBootstrapStateRequest,
	verifyExecutionBootstrapStateReply,
} from "./execution-bootstrap-state.js";
import { executionBootstrapStateFixture } from "./testing/execution-bootstrap-state.fixture.js";

function bootstrapStateTests() {
	it("roundtrips PUBLIC SYNTHETIC metadata without granting runtime authority", () => {
		const f = executionBootstrapStateFixture();
		expect(
			verifyExecutionBootstrapStateRequest(f.request, f.trust, f.now),
		).toEqual(f.request);
		expect(
			verifyExecutionBootstrapStateReply(
				f.reply,
				f.request,
				f.trust,
				f.expected,
				f.now,
			),
		).toEqual(f.reply);
		expect(f.reply.runtimeAvailable).toBe(false);
		expect(f.reply.bootstrap.controlRequestHash).not.toBe(
			f.request.requestHash,
		);
	});
	it.each([
		"bootstrapReceiptId",
		"applicationBootstrapSha256",
		"applicationRuntimeSha256",
		"runnerClaimHash",
		"acceptedAt",
		"savedSessionIdHash",
		"nonce",
		"issuedAt",
		"expiresAt",
	])("commits every request field including %s", (field) => {
		const f = executionBootstrapStateFixture();
		const changed = structuredClone(f.request) as unknown as Record<
			string,
			unknown
		>;
		changed[field] =
			typeof changed[field] === "number"
				? Number(changed[field]) - 1
				: field === "nonce"
					? Buffer.alloc(32, 8).toString("base64url")
					: field.endsWith("Id")
						? "other-receipt"
						: "e".repeat(64);
		expect(executionBootstrapStateRequestHash(changed)).not.toBe(
			f.request.requestHash,
		);
		expect(() =>
			verifyExecutionBootstrapStateRequest(changed, f.trust, f.now),
		).toThrow();
	});
	it.each([
		"claimId",
		"executionAssertionHash",
		"controlRequestHash",
		"evidenceHash",
		"configSha256",
	])("rejects re-signed mismatched original %s", (field) => {
		const f = executionBootstrapStateFixture();
		const input = structuredClone(f.replyInput);
		Object.assign(input.bootstrap, { [field]: "e".repeat(64) });
		const reply = signExecutionBootstrapStateReply(input, f.evidencePrivateKey);
		expect(() =>
			verifyExecutionBootstrapStateReply(
				reply,
				f.request,
				f.trust,
				f.expected,
				f.now,
			),
		).toThrow();
	});
	it.each(["rootProcess", "runtimeProcess"])(
		"rejects re-signed %s drift",
		(field) => {
			const f = executionBootstrapStateFixture();
			const input = structuredClone(f.replyInput);
			input.bootstrap[field as "rootProcess"].pid += 10;
			const reply = signExecutionBootstrapStateReply(
				input,
				f.evidencePrivateKey,
			);
			expect(() =>
				verifyExecutionBootstrapStateReply(
					reply,
					f.request,
					f.trust,
					f.expected,
					f.now,
				),
			).toThrow();
		},
	);
	it.each([
		"revoked",
		"duplicate",
		"cross-role",
		"wrong-scope",
		"wrong-revision",
	])("rejects CURRENT trust %s", (mode) => {
		const f = executionBootstrapStateFixture();
		const trust = structuredClone(f.trust);
		const key = trust.keys.find((k) => k.role === "backend-response")!;
		if (mode === "revoked") {
			key.status = "revoked";
		}
		if (mode === "duplicate") {
			trust.keys.push({ ...key });
		}
		if (mode === "cross-role") {
			trust.keys.find((k) => k.role === "operator-policy")!.publicKey =
				key.publicKey;
		}
		if (mode === "wrong-scope") {
			key.projectId = "other-project";
		}
		if (mode === "wrong-revision") {
			key.issuerRevision++;
		}
		expect(() =>
			verifyExecutionBootstrapStateReply(
				f.reply,
				f.request,
				trust,
				f.expected,
				f.now,
			),
		).toThrow();
	});
	it.each([2199, 2250, 2252, 2450, NaN, Infinity])(
		"denies invalid or non-current read time %s",
		(now) => {
			const f = executionBootstrapStateFixture();
			expect(() =>
				verifyExecutionBootstrapStateReply(
					f.reply,
					f.request,
					f.trust,
					f.expected,
					now,
				),
			).toThrow();
		},
	);
	it.each(["body", "payload", "requestHash", "callback", "path"])(
		"rejects reply unknown field %s",
		(field) => {
			const f = executionBootstrapStateFixture();
			expect(() =>
				signExecutionBootstrapStateReply(
					{ ...f.replyInput, [field]: "forbidden" },
					f.evidencePrivateKey,
				),
			).toThrow();
		},
	);
	it("does not replace original business hash with the READ hash", () => {
		const f = executionBootstrapStateFixture();
		expect(() =>
			signExecutionBootstrapStateReply(
				{
					...f.replyInput,
					bootstrap: {
						...f.replyInput.bootstrap,
						controlRequestHash: f.request.requestHash,
					},
				},
				f.evidencePrivateKey,
			),
		).toThrow();
	});
	it("rejects duplicate JSON fields, oversized input and caller signer coercion", () => {
		const f = executionBootstrapStateFixture();
		expect(() =>
			verifyExecutionBootstrapStateRequest(
				JSON.stringify(f.request).replace("{", '{"version":2,'),
				f.trust,
				f.now,
			),
		).toThrow();
		expect(() =>
			verifyExecutionBootstrapStateRequest(" ".repeat(65537), f.trust, f.now),
		).toThrow();
		expect(() =>
			signExecutionBootstrapStateRequest(f.input, {} as string),
		).toThrow();
	});
	it("caps at original deadline and 250ms without an arrival reset", () => {
		const f = executionBootstrapStateFixture();
		expect(() =>
			signExecutionBootstrapStateRequest(
				{ ...f.input, expiresAt: f.input.issuedAt + 251 },
				f.backendPrivateKey,
			),
		).toThrow();
		expect(() =>
			verifyExecutionBootstrapStateReply(
				f.reply,
				f.request,
				f.trust,
				f.expected,
				f.request.expiresAt,
			),
		).toThrow();
		expect(() =>
			signExecutionBootstrapStateRequest(
				{
					...f.input,
					subject: {
						...f.input.subject,
						executionExpiresAt: f.input.expiresAt - 1,
					},
				},
				f.backendPrivateKey,
			),
		).toThrow();
	});
	it.each([
		"issuerId",
		"issuerRevision",
		"keyRevision",
		"revocationRevision",
		"controllerRegistrationId",
		"registrationRevision",
		"rootBootId",
		"controllerInstanceId",
		"assignedScopeHash",
	])(
		"rejects re-signed registration drift %s without trusting caller echoes",
		(field) => {
			const f = executionBootstrapStateFixture();
			const input = structuredClone(f.replyInput);
			const r = input.registration as unknown as Record<string, unknown>;
			r[field] =
				typeof r[field] === "number"
					? Number(r[field]) + 1
					: field.endsWith("Hash")
						? "e".repeat(64)
						: "other-registration";
			expect(() =>
				signExecutionBootstrapStateReply(input, f.evidencePrivateKey),
			).toThrow();
		},
	);
	it.each([
		"observed-before-request",
		"completed-after-observation",
		"accepted-after-completed",
		"expires-after-request",
		"wrong-audience",
		"ready-actor-drift",
		"wrong-runtime-uid",
	])("rejects invalid stage chronology or scope: %s", (mode) => {
		const f = executionBootstrapStateFixture();
		const input = structuredClone(f.replyInput);
		if (mode === "observed-before-request") {
			input.observedAt = f.request.issuedAt - 1;
		}
		if (mode === "completed-after-observation") {
			input.bootstrap.completedAt = input.observedAt + 1;
		}
		if (mode === "accepted-after-completed") {
			input.bootstrap.acceptedAt = input.bootstrap.completedAt + 1;
		}
		if (mode === "expires-after-request") {
			input.expiresAt = f.request.expiresAt + 1;
		}
		if (mode === "wrong-audience") {
			input.audience = "ploy:execution-read:v1";
		}
		if (mode === "ready-actor-drift") {
			input.registration.controllerReadyEvidence.subject.taskId = "other-task";
		}
		if (mode === "wrong-runtime-uid") {
			Object.assign(input.bootstrap.runtimeProcess, { uid: 0 });
		}
		expect(() =>
			signExecutionBootstrapStateReply(input, f.evidencePrivateKey),
		).toThrow();
	});
	it("rejects a fully re-signed mixed READ echo instead of accepting the same stage alone", () => {
		const f = executionBootstrapStateFixture();
		const request = signExecutionBootstrapStateRequest(
			{ ...f.input, nonce: Buffer.alloc(32, 0x19).toString("base64url") },
			f.backendPrivateKey,
		);
		const reply = signExecutionBootstrapStateReply(
			{ ...f.replyInput, request },
			f.evidencePrivateKey,
		);
		expect(() =>
			verifyExecutionBootstrapStateReply(
				reply,
				f.request,
				f.trust,
				f.expected,
				f.now,
			),
		).toThrow();
	});
	it("validates a CURRENT read observation, not historical completedAt", () => {
		const f = executionBootstrapStateFixture();
		expect(f.reply.bootstrap.completedAt).toBeLessThan(f.request.issuedAt);
		expect(
			verifyExecutionBootstrapStateReply(
				f.reply,
				f.request,
				f.trust,
				f.expected,
				f.now,
			),
		).toEqual(f.reply);
		const reply = signExecutionBootstrapStateReply(
			{ ...f.replyInput, observedAt: f.now + 1 },
			f.evidencePrivateKey,
		);
		expect(() =>
			verifyExecutionBootstrapStateReply(
				reply,
				f.request,
				f.trust,
				f.expected,
				f.now,
			),
		).toThrow();
	});
}
describe(
	"bootstrap-state PURE codecs, not a completed-stage producer",
	bootstrapStateTests,
);

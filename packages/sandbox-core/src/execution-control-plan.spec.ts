import { describe, expect, it } from "vitest";

import { executionSignedBytes } from "./execution-authority.js";
import {
	executionControlPlanHash,
	executionControlPlanRequestSchema,
	executionControlPlanReplySchema,
	executionControlPlanRequestHash,
	executionControlPlanSemanticHash,
	signExecutionControlPlanRequest,
	signExecutionControlPlanReply,
	verifyExecutionControlPlanRequest,
	verifyExecutionControlPlanReply,
} from "./execution-control-plan.js";
import { executionControlPlanFixture } from "./testing/execution-control-plan.fixture.js";

import type { ExecutionAssertion } from "./execution-control.js";

const actions: ExecutionAssertion["action"][] = [
	"bootstrap-pinned",
	"transfer-chunk",
	"restore",
	"install-current-auth",
	"start-restored",
];
function edit<T>(raw: T, path: string, value: unknown): T {
	const copy = structuredClone(raw),
		keys = path.split(".");
	let target = copy as Record<string, unknown>;
	for (const key of keys.slice(0, -1)) {
		target = target[key] as Record<string, unknown>;
	}
	target[keys[keys.length - 1]] = value;
	return copy;
}
function controlPlanTests() {
	it.each([
		"backendDeploymentId",
		"organizationId",
		"projectId",
		"delegationHash",
	])("rejects enrolled key %s scope drift", (field) => {
		const f = executionControlPlanFixture();
		const key = f.trust.keys.find((k) => k.role === "platform-request")!;
		Object.assign(key, {
			[field]: field === "delegationHash" ? "e".repeat(64) : "other-scope",
		});
		expect(() =>
			verifyExecutionControlPlanRequest(f.request, f.trust, f.now),
		).toThrow("EXECUTION_CONTROL_PLAN_INVALID");
	});
	it("pins exact controller provenance across check READs without silently rehashing a plan", () => {
		const f = executionControlPlanFixture();
		const subject = structuredClone(f.request.subject);
		subject.controllerReadyEvidence.observedAt += 1;
		const request = signExecutionControlPlanRequest(
			{
				...f.input,
				subject,
				mode: "check",
				expectedPlan: {
					operationId: f.reply.operationId,
					planRevision: f.reply.planRevision,
					planHash: f.reply.planHash,
				},
				nonce: Buffer.alloc(32, 9).toString("base64url"),
			},
			f.platformPrivateKey,
		);
		expect(executionControlPlanHash({ ...f.reply, request })).not.toBe(
			f.reply.planHash,
		);
		expect(() =>
			signExecutionControlPlanReply(
				{ ...f.replyInput, request },
				f.backendPrivateKey,
			),
		).toThrow("EXECUTION_CONTROL_PLAN_INVALID");
	});
	it.each(actions)(
		"verifies independently signed %s business hashes and current trust",
		(action) => {
			const f = executionControlPlanFixture(action);
			expect(
				verifyExecutionControlPlanRequest(
					JSON.stringify(f.request),
					f.trust,
					f.now,
				),
			).toEqual(f.request);
			expect(
				verifyExecutionControlPlanReply(
					JSON.stringify(f.reply),
					f.request,
					f.trust,
					f.now,
				),
			).toEqual(f.reply);
			expect(
				executionControlPlanSemanticHash(f.request, f.reply.businessBody),
			).toBe(f.control.request.assertion.requestHash);
		},
	);
	it("retains the immutable plan hash across fresh READ nonce/times and resolve/check", () => {
		const f = executionControlPlanFixture();
		const request = signExecutionControlPlanRequest(
			{
				...f.input,
				mode: "check",
				expectedPlan: {
					operationId: f.reply.operationId,
					planRevision: f.reply.planRevision,
					planHash: f.reply.planHash,
				},
				nonce: Buffer.alloc(32, 4).toString("base64url"),
				issuedAt: 2210,
				expiresAt: 2460,
			},
			f.platformPrivateKey,
		);
		const reply = signExecutionControlPlanReply(
			{ ...f.replyInput, request, expiresAt: 2460 },
			f.backendPrivateKey,
		);
		expect(reply.planHash).toBe(f.reply.planHash);
		expect(request.requestHash).not.toBe(f.request.requestHash);
		expect(reply.signature).not.toBe(f.reply.signature);
		expect(
			verifyExecutionControlPlanReply(reply, request, f.trust, f.now),
		).toEqual(reply);
		expect(() =>
			verifyExecutionControlPlanReply(reply, f.request, f.trust, f.now),
		).toThrow("EXECUTION_CONTROL_PLAN_INVALID");
	});
	it.each([
		"operationId",
		"planRevision",
		"contentHash",
		"request.idempotencyKey",
		"request.subject.rootBootId",
		"businessBody.body.runnerClaimHash",
	])("includes stable %s in the plan commitment", (path) => {
		const f = executionControlPlanFixture();
		const value =
			path === "planRevision"
				? 2
				: path.includes("Hash") || path === "contentHash"
					? "e".repeat(64)
					: "other-identity";
		const changed = edit(f.reply, path, value);
		if (path === "contentHash") {
			changed.request.contentHash = changed.contentHash;
		}
		expect(executionControlPlanHash(changed)).not.toBe(f.reply.planHash);
	});
	it.each([
		["authorityClass", "read"],
		["purpose", "metadata"],
		["action", "current-authorization"],
		["audience", "ploy:execution-control:v1"],
		["mode", "check"],
		[
			"expectedPlan",
			{ operationId: "x", planRevision: 1, planHash: "a".repeat(64) },
		],
		["expiresAt", 2451],
		["expiresAt", 2200],
		["issuedAt", Number.MAX_SAFE_INTEGER + 1],
		["nonce", "_".repeat(43)],
		["signature", "_".repeat(86)],
		["callback", "https://untrusted.invalid"],
	])("rejects request schema mutation %s", (path, value) => {
		const f = executionControlPlanFixture();
		expect(
			executionControlPlanRequestSchema.safeParse(edit(f.request, path, value))
				.success,
		).toBe(false);
	});
	it.each([
		"contentHash",
		"controlRequestHash",
		"idempotencyKey",
		"subject.rootBootId",
		"requestHash",
		"signature",
		"keyId",
		"registryRevision",
	])("rejects signed request mutation %s", (path) => {
		const f = executionControlPlanFixture(),
			value =
				path === "registryRevision"
					? 2
					: path.includes("Hash")
						? "e".repeat(64)
						: "different";
		expect(() =>
			verifyExecutionControlPlanRequest(
				edit(f.request, path, value),
				f.trust,
				f.now,
			),
		).toThrow("EXECUTION_CONTROL_PLAN_INVALID");
	});
	it.each([
		"planHash",
		"businessBody.body.runnerClaimHash",
		"operationId",
		"planRevision",
		"issuerRevision",
		"signature",
	])("rejects signed reply mutation %s", (path) => {
		const f = executionControlPlanFixture(),
			value =
				path === "planRevision" || path === "issuerRevision"
					? 2
					: path.includes("Hash")
						? "e".repeat(64)
						: "different";
		expect(() =>
			verifyExecutionControlPlanReply(
				edit(f.reply, path, value),
				f.request,
				f.trust,
				f.now,
			),
		).toThrow("EXECUTION_CONTROL_PLAN_INVALID");
	});
	it.each([2199, 2450, 2451, NaN, Infinity, 2220.5])(
		"rejects invalid or expired verification time %s",
		(now) => {
			const f = executionControlPlanFixture();
			expect(() =>
				verifyExecutionControlPlanReply(f.reply, f.request, f.trust, now),
			).toThrow("EXECUTION_CONTROL_PLAN_INVALID");
		},
	);
	it.each(["platform-request", "backend-response"])(
		"rejects current revocation of %s",
		(role) => {
			const f = executionControlPlanFixture();
			f.trust.keys.find((k) => k.role === role)!.status = "revoked";
			expect(() =>
				verifyExecutionControlPlanReply(f.reply, f.request, f.trust, f.now),
			).toThrow("EXECUTION_CONTROL_PLAN_INVALID");
		},
	);
	it("rejects duplicate current keys and cross-role public-key reuse", () => {
		const f = executionControlPlanFixture();
		const duplicate = structuredClone(f.trust);
		duplicate.keys.push(structuredClone(duplicate.keys[0]));
		expect(() =>
			verifyExecutionControlPlanReply(f.reply, f.request, duplicate, f.now),
		).toThrow("EXECUTION_CONTROL_PLAN_INVALID");
		const reused = structuredClone(f.trust);
		reused.keys[0].publicKey = reused.keys[1].publicKey;
		expect(() =>
			verifyExecutionControlPlanReply(f.reply, f.request, reused, f.now),
		).toThrow("EXECUTION_CONTROL_PLAN_INVALID");
	});
	it("rejects duplicate JSON keys before projection and class substitution", () => {
		const f = executionControlPlanFixture();
		const raw = JSON.stringify(f.reply).replace(
			'"current":true',
			'"current":true,"current":true',
		);
		expect(() =>
			verifyExecutionControlPlanReply(raw, f.request, f.trust, f.now),
		).toThrow("EXECUTION_CONTROL_PLAN_INVALID");
		expect(() =>
			verifyExecutionControlPlanRequest(f.control.request, f.trust, f.now),
		).toThrow("EXECUTION_CONTROL_PLAN_INVALID");
		expect(() =>
			verifyExecutionControlPlanReply(
				f.control.request,
				f.request,
				f.trust,
				f.now,
			),
		).toThrow("EXECUTION_CONTROL_PLAN_INVALID");
	});
	it("binds contentHash separately from the recovery parentContentHash", () => {
		const f = executionControlPlanFixture();
		expect(f.request.contentHash).not.toBe(f.request.subject.parentContentHash);
		const request = signExecutionControlPlanRequest(
			{ ...f.input, contentHash: f.request.subject.parentContentHash },
			f.platformPrivateKey,
		);
		expect(
			executionControlPlanHash({
				...f.reply,
				request,
				contentHash: request.contentHash,
			}),
		).not.toBe(f.reply.planHash);
	});
	it.each([
		["current", false],
		["state", "unknown"],
		["contentHash", "e".repeat(64)],
		["businessBody.expectedStageReceiptId", "other"],
		["businessBody.runtimeSha256", "e".repeat(64)],
		["businessBody.body.callback", "untrusted"],
	])("rejects reply schema mutation %s", (path, value) => {
		const f = executionControlPlanFixture();
		expect(
			executionControlPlanReplySchema.safeParse(edit(f.reply, path, value))
				.success,
		).toBe(false);
	});
	it("does not accept an action-mismatched business union", () => {
		const f = executionControlPlanFixture(),
			other = executionControlPlanFixture("bootstrap-pinned");
		expect(
			executionControlPlanReplySchema.safeParse({
				...f.reply,
				businessBody: other.reply.businessBody,
			}).success,
		).toBe(false);
	});
	it("uses transport requestHash over the entire unsigned request, not Root business bytes", () => {
		const f = executionControlPlanFixture();
		expect(executionControlPlanRequestHash(f.request)).toBe(
			f.request.requestHash,
		);
		expect(f.request.requestHash).not.toBe(f.request.controlRequestHash);
		expect(executionSignedBytes(f.reply.request)).toEqual(
			executionSignedBytes(f.request),
		);
	});
}
describe(
	"private control plan metadata codec, never a Root effect grant",
	controlPlanTests,
);

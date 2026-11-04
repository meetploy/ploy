import { sign } from "node:crypto";

import { describe, expect, it } from "vitest";

import {
	executionSignedBytes,
	executionCanonicalHash,
} from "./execution-authority.js";
import { signExecutionControlPlanReply } from "./execution-control-plan.js";
import {
	executionControlUseRequestSchema,
	executionControlPlanReplyProjectionSchema,
	executionControlClaimUseSchema,
	reconstructExecutionControlPlanReply,
	verifyExecutionControlUseBundle,
	EXECUTION_CONTROL_USE_METADATA_BYTES,
	signExecutionControlClaimUse,
	projectExecutionControlPlanReply,
} from "./execution-control-use.js";
import { executionControlUseFixture } from "./testing/execution-control-use.fixture.js";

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
function useTests() {
	it("rejects a correctly signed claim attestation for a different immutable Source plan reference", async () => {
		const f = await executionControlUseFixture();
		const claimUse = signExecutionControlClaimUse(
			{ ...f.claimUseInput, claim: { ...f.claim, planHash: "f".repeat(64) } },
			f.evidencePrivateKey,
		);
		expect(() =>
			verifyExecutionControlUseBundle(
				{ ...f.bundle, claimUse },
				f.request,
				f.heldRequest,
				f.trust,
				f.now,
			),
		).toThrow("EXECUTION_CONTROL_USE_INVALID");
	});
	it.each(["plan", "snapshot"])(
		"a newly signed bundle cannot extend a shorter %s expiry",
		async (kind) => {
			const f = await executionControlUseFixture();
			let bundle = f.bundle,
				input = f.claimUseInput;
			if (kind === "plan") {
				const { signature: _signature, ...body } = f.fullPlanReply;
				const reply = signExecutionControlPlanReply(
					{ ...body, expiresAt: 2400 },
					f.backendPrivateKey,
				);
				bundle = {
					...bundle,
					planReplyProjection: projectExecutionControlPlanReply(
						reply,
						reply.request,
						f.trust,
						f.now,
					),
				};
				input = {
					...input,
					sourcePlanReplyHash: executionCanonicalHash(
						"execution-control-plan-reply",
						reply,
					),
				};
			} else {
				const { signature: _signature, ...body } = bundle.snapshot;
				const unsigned = { ...body, expiresAt: 2400 };
				const snapshot = {
					...unsigned,
					signature: sign(
						null,
						executionSignedBytes(unsigned),
						f.evidencePrivateKey,
					).toString("base64url"),
				};
				bundle = { ...bundle, snapshot };
				input = {
					...input,
					resourceSnapshotHash: executionCanonicalHash(
						"execution-control-resource-snapshot",
						snapshot,
					),
				};
			}
			bundle = {
				...bundle,
				claimUse: signExecutionControlClaimUse(input, f.evidencePrivateKey),
			};
			expect(() =>
				verifyExecutionControlUseBundle(
					bundle,
					f.request,
					f.heldRequest,
					f.trust,
					f.now,
				),
			).toThrow("EXECUTION_CONTROL_USE_INVALID");
		},
	);
	it.each(actions)(
		"verifies %s three-signature join using only privately held business bytes",
		async (action) => {
			const f = await executionControlUseFixture(action);
			expect(
				verifyExecutionControlUseBundle(
					JSON.stringify(f.bundle),
					f.request,
					f.heldRequest,
					f.trust,
					f.now,
				),
			).toEqual(f.bundle);
			const full = reconstructExecutionControlPlanReply(
				f.bundle.planReplyProjection,
				f.heldRequest,
			);
			expect(executionSignedBytes(full)).toEqual(
				executionSignedBytes(f.fullPlanReply),
			);
			expect("businessBody" in f.bundle.planReplyProjection).toBe(false);
			expect("body" in f.request).toBe(false);
		},
	);
	it("a maximum private chunk does not change the bounded metadata plane or leak bytes into it", async () => {
		const f = await executionControlUseFixture("transfer-chunk", true);
		if (!("chunkBase64" in f.heldRequest.body)) {
			throw new Error("Missing synthetic chunk");
		}
		expect(f.heldRequest.body.chunkBase64.length).toBe(262144);
		const wire = executionSignedBytes(f.bundle).toString("utf8"),
			requestWire = executionSignedBytes(f.request).toString("utf8");
		expect(Buffer.byteLength(wire)).toBeLessThan(
			EXECUTION_CONTROL_USE_METADATA_BYTES,
		);
		expect(wire.includes(f.heldRequest.body.chunkBase64)).toBe(false);
		expect(wire.includes('"businessBody"')).toBe(false);
		expect(wire.includes('"chunkBase64"')).toBe(false);
		expect(requestWire.includes(f.heldRequest.body.chunkBase64)).toBe(false);
		expect(
			verifyExecutionControlUseBundle(
				wire,
				f.request,
				f.heldRequest,
				f.trust,
				f.now,
			),
		).toEqual(f.bundle);
	});
	it.each([
		"body",
		"businessBody",
		"executionRequest",
		"chunkBase64",
		"credentialCapsule",
	])(
		"rejects private %s in the new request or incomplete projection",
		async (field) => {
			const f = await executionControlUseFixture();
			expect(
				executionControlUseRequestSchema.safeParse({
					...f.request,
					[field]: "PRIVATE-MUST-NOT-TRAVEL",
				}).success,
			).toBe(false);
			expect(
				executionControlPlanReplyProjectionSchema.safeParse({
					...f.bundle.planReplyProjection,
					[field]: "PRIVATE-MUST-NOT-TRAVEL",
				}).success,
			).toBe(false);
		},
	);
	it.each(["sourcePlanReplyHash", "resourceSnapshotHash", "signature"])(
		"rejects altered attestation %s",
		async (field) => {
			const f = await executionControlUseFixture();
			const value = field === "signature" ? "A".repeat(86) : "f".repeat(64);
			expect(() =>
				verifyExecutionControlUseBundle(
					edit(f.bundle, `claimUse.${field}`, value),
					f.request,
					f.heldRequest,
					f.trust,
					f.now,
				),
			).toThrow("EXECUTION_CONTROL_USE_INVALID");
		},
	);
	it.each([
		"postClaimPin.attemptCasRevision",
		"postClaimPin.allocationCasRevision",
		"postClaimPin.ownerRevision",
		"postClaimPin.repositoryAuthorizationRevision",
		"postClaimPin.configurationPolicyRevision",
		"preClaimPin.attemptCasRevision",
	])(
		"rejects invented or changed %s instead of rewriting a signed pin",
		async (field) => {
			const f = await executionControlUseFixture();
			expect(
				executionControlClaimUseSchema.safeParse(
					edit(f.bundle.claimUse, field, 99),
				).success,
			).toBe(false);
		},
	);
	it.each(["executionAssertionHash", "requestHash", "nonceHash", "planHash"])(
		"rejects changed persisted claim %s",
		async (field) => {
			const f = await executionControlUseFixture();
			expect(() =>
				verifyExecutionControlUseBundle(
					edit(f.bundle, `claimUse.claim.${field}`, "f".repeat(64)),
					f.request,
					f.heldRequest,
					f.trust,
					f.now,
				),
			).toThrow("EXECUTION_CONTROL_USE_INVALID");
		},
	);
	it("never manufactures the new commitment for a legacy persisted claim projection", async () => {
		const f = await executionControlUseFixture(),
			claim = { ...f.bundle.claimUse.claim } as Record<string, unknown>;
		delete claim.executionAssertionHash;
		expect(
			executionControlClaimUseSchema.safeParse({ ...f.bundle.claimUse, claim })
				.success,
		).toBe(false);
		expect(f.legacyClaim).not.toHaveProperty("executionAssertionHash");
	});
	it.each(["unknown", "committed"])(
		"cannot convert %s claim metadata to current use authority",
		async (state) => {
			const f = await executionControlUseFixture();
			expect(
				executionControlClaimUseSchema.safeParse(
					edit(f.bundle.claimUse, "claim.state", state),
				).success,
			).toBe(false);
		},
	);
	it.each([2252, 2450, 32000, NaN, Infinity, 2260.5])(
		"rejects stale, future or nonintegral now=%s",
		async (now) => {
			const f = await executionControlUseFixture();
			expect(() =>
				verifyExecutionControlUseBundle(
					f.bundle,
					f.request,
					f.heldRequest,
					f.trust,
					now,
				),
			).toThrow("EXECUTION_CONTROL_USE_INVALID");
		},
	);
	it.each(["platform-request", "controller-evidence", "backend-response"])(
		"rejects currently revoked %s instead of cached signature validity",
		async (role) => {
			const f = await executionControlUseFixture();
			f.trust.keys.find((k) => k.role === role)!.status = "revoked";
			expect(() =>
				verifyExecutionControlUseBundle(
					f.bundle,
					f.request,
					f.heldRequest,
					f.trust,
					f.now,
				),
			).toThrow("EXECUTION_CONTROL_USE_INVALID");
		},
	);
	it("does not mix old/new independently valid nonce-bound responses", async () => {
		const first = await executionControlUseFixture(
				"bootstrap-pinned",
				false,
				0x61,
			),
			next = await executionControlUseFixture("bootstrap-pinned", false, 0x62);
		for (const bundle of [
			{ ...first.bundle, snapshot: next.bundle.snapshot },
			{ ...first.bundle, planReplyProjection: next.bundle.planReplyProjection },
			{ ...first.bundle, claimUse: next.bundle.claimUse },
		]) {
			expect(() =>
				verifyExecutionControlUseBundle(
					bundle,
					first.request,
					first.heldRequest,
					first.trust,
					first.now,
				),
			).toThrow("EXECUTION_CONTROL_USE_INVALID");
		}
	});
	it("rejects the original consumed assertion nonce as a new Root use nonce", async () => {
		const f = await executionControlUseFixture();
		expect(
			executionControlUseRequestSchema.safeParse({
				...f.request,
				nonce: f.heldRequest.assertion.nonce,
			}).success,
		).toBe(false);
	});
	it("wrong or changed private handle bytes fail original Source signature verification", async () => {
		const f = await executionControlUseFixture();
		const held = {
			...f.heldRequest,
			body: {
				bootstrapSha256: "f".repeat(64),
				applicationRuntimeSha256: f.heldRequest.runtimeSha256,
			},
		};
		expect(() =>
			verifyExecutionControlUseBundle(
				f.bundle,
				f.request,
				held,
				f.trust,
				f.now,
			),
		).toThrow("EXECUTION_CONTROL_USE_INVALID");
	});
	it("retains original claim time and every shorter bound", async () => {
		const f = await executionControlUseFixture();
		for (const [path, value] of [
			["claim.claimedAt", 1999],
			["claim.authorityExpiresAt", 32001],
			["request.issuedAt", 2199],
			["observedAt", 2249],
			["expiresAt", 2451],
		] as const) {
			expect(
				executionControlClaimUseSchema.safeParse(
					edit(f.bundle.claimUse, path, value),
				).success,
			).toBe(false);
		}
	});
	it("rejects duplicate JSON and accessors without executing them or logging private data", async () => {
		const f = await executionControlUseFixture();
		let called = false;
		const raw = JSON.stringify(f.bundle).replace(
			'"snapshot":',
			'"snapshot":null,"snapshot":',
		);
		expect(() =>
			verifyExecutionControlUseBundle(
				raw,
				f.request,
				f.heldRequest,
				f.trust,
				f.now,
			),
		).toThrow("EXECUTION_CONTROL_USE_INVALID");
		expect(() =>
			verifyExecutionControlUseBundle(
				{
					...f.bundle,
					get claimUse() {
						called = true;
						return f.bundle.claimUse;
					},
				},
				f.request,
				f.heldRequest,
				f.trust,
				f.now,
			),
		).toThrow("EXECUTION_CONTROL_USE_INVALID");
		expect(called).toBe(false);
	});
}
describe(
	"unexported body-free claim-use metadata codec, never a Root effect permit",
	useTests,
);

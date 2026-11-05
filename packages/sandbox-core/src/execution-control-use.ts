import { createPrivateKey, sign } from "node:crypto";

import { z } from "zod";

import {
	ExecutionAuthorityError,
	executionCanonicalHash,
	executionSignedBytes,
	parseExecutionJson,
	verifyExecutionSignature,
} from "./execution-authority.js";
import { executionControlClaimSchema } from "./execution-control-claim-contract.js";
import {
	executionControlPlanReplySchema,
	verifyExecutionControlPlanReply,
} from "./execution-control-plan.js";
import {
	executionAssertionSchema,
	executionControlRequestSchema,
	executionControlRequestHash,
	verifyExecutionControlRequest,
} from "./execution-control.js";
import { executionRegistrationPublicTrustSchema } from "./execution-registration.js";
import {
	executionRootAuthorizationPinSchema,
	executionRootSnapshotSchema,
	verifyExecutionRootSnapshot,
} from "./execution-root-authorization.js";

import type {
	ExecutionControlPlanRequest,
	ExecutionControlPlanReply,
} from "./execution-control-plan.js";
import type { ExecutionControlRequest } from "./execution-control.js";
import type { ExecutionRegistrationPublicTrust } from "./execution-registration.js";

const f = executionAssertionSchema.shape;
const signature = f.signature.refine(
	(value) => Buffer.from(value, "base64url").toString("base64url") === value,
);
export const EXECUTION_CONTROL_USE_METADATA_BYTES = 128 * 1024;
export const executionControlUseRequestSchema = z
	.object({
		version: z.literal(2),
		authorityClass: z.literal("root-control-use-request"),
		purpose: z.literal("execution-recovery"),
		audience: z.literal("ploy:execution-control:v1"),
		executionAssertion: executionAssertionSchema.refine(
			(a) => signature.safeParse(a.signature).success,
		),
		claimId: f.idempotencyKey,
		nonce: f.nonce,
		issuedAt: f.issuedAt,
		expiresAt: f.expiresAt,
	})
	.strict()
	.refine(
		(v) =>
			v.nonce !== v.executionAssertion.nonce &&
			v.issuedAt >= v.executionAssertion.issuedAt &&
			v.expiresAt > v.issuedAt &&
			v.expiresAt - v.issuedAt <= 250 &&
			v.expiresAt <= v.executionAssertion.expiresAt,
		{ message: "Invalid control use nonce or window" },
	);
export type ExecutionControlUseRequest = z.infer<
	typeof executionControlUseRequestSchema
>;
const { businessBody: _privateBody, ...projectionFields } =
	executionControlPlanReplySchema.shape;
/** INCOMPLETE metadata only. Its original Source signature is verifiable ONLY after private reconstruction. */
export const executionControlPlanReplyProjectionSchema = z
	.object(projectionFields)
	.strict();
export type ExecutionControlPlanReplyProjection = z.infer<
	typeof executionControlPlanReplyProjectionSchema
>;
/** Proposed required use projection. Does NOT modify/backfill the existing passive journal schema. */
export const executionControlUseClaimSchema = executionControlClaimSchema
	.safeExtend({ executionAssertionHash: f.contentHash })
	.refine((v) => v.state === "intent", {
		message: "Use requires the exact nonterminal intent",
	});
export const executionControlClaimUseSchema = z
	.object({
		version: z.literal(2),
		authorityClass: z.literal("platform-control-claim-use"),
		purpose: z.literal("execution-recovery"),
		audience: z.literal("ploy:execution-control:v1"),
		platformIssuerId: f.issuerId,
		keyId: f.keyId,
		keyRevision: f.keyRevision,
		registryRevision: f.registryRevision,
		backendDeploymentId: f.issuerId,
		request: executionControlUseRequestSchema,
		claim: executionControlUseClaimSchema,
		preClaimPin: executionRootAuthorizationPinSchema,
		postClaimPin: executionRootAuthorizationPinSchema,
		sourcePlanReplyHash: f.contentHash,
		resourceSnapshotHash: f.contentHash,
		observedAt: f.issuedAt,
		expiresAt: f.expiresAt,
		signature,
	})
	.strict()
	.refine(
		(v) => {
			const r = v.request,
				a = r.executionAssertion,
				c = v.claim;
			return (
				c.id === r.claimId &&
				c.executionAssertionHash ===
					executionCanonicalHash("execution-control-assertion", a) &&
				c.claimedAt >= a.issuedAt &&
				c.claimedAt < c.authorityExpiresAt &&
				c.authorityExpiresAt <= a.expiresAt &&
				r.issuedAt >= c.claimedAt &&
				v.observedAt >= r.issuedAt &&
				v.observedAt < v.expiresAt &&
				v.expiresAt <= r.expiresAt &&
				v.expiresAt <= c.authorityExpiresAt &&
				c.preClaimCasRevision === a.pin.attemptCasRevision &&
				c.claimCasRevision === v.postClaimPin.attemptCasRevision &&
				c.action === a.action &&
				c.requestHash === a.requestHash &&
				c.idempotencyKey === a.idempotencyKey &&
				c.scopeHash === a.scopeHash &&
				c.controllerInstanceId === a.controllerInstanceId &&
				c.rootBootId === a.rootBootId &&
				c.nonceHash ===
					executionCanonicalHash("execution-control-nonce", a.nonce) &&
				same(v.preClaimPin, a.pin) &&
				same(v.postClaimPin, {
					...a.pin,
					attemptCasRevision: c.claimCasRevision,
				})
			);
		},
		{
			message:
				"Claim use differs from original assertion, persisted commitment, CAS or window",
		},
	);
export type ExecutionControlClaimUse = z.infer<
	typeof executionControlClaimUseSchema
>;
export const executionControlUseBundleSchema = z
	.object({
		snapshot: executionRootSnapshotSchema,
		planReplyProjection: executionControlPlanReplyProjectionSchema,
		claimUse: executionControlClaimUseSchema,
	})
	.strict();
export type ExecutionControlUseBundle = z.infer<
	typeof executionControlUseBundleSchema
>;
function invalid(): never {
	throw new ExecutionAuthorityError("EXECUTION_CONTROL_USE_INVALID");
}
function same(a: unknown, b: unknown): boolean {
	return executionSignedBytes(a).equals(executionSignedBytes(b));
}
function safe(
	raw: unknown,
	limit = EXECUTION_CONTROL_USE_METADATA_BYTES,
): unknown {
	if (typeof raw === "string" && Buffer.byteLength(raw) > limit) {
		return invalid();
	}
	const v = typeof raw === "string" ? parseExecutionJson(raw) : raw;
	if (executionSignedBytes(v).byteLength > limit) {
		return invalid();
	}
	return v;
}
export function executionControlAssertionHash(raw: unknown): string {
	return executionCanonicalHash(
		"execution-control-assertion",
		executionAssertionSchema.parse(safe(raw)),
	);
}
/** Backend projection utility only; full Source packet is verified before any private bytes are removed. */
export function projectExecutionControlPlanReply(
	raw: unknown,
	request: ExecutionControlPlanRequest,
	trust: ExecutionRegistrationPublicTrust,
	now: number,
): ExecutionControlPlanReplyProjection {
	try {
		const full = verifyExecutionControlPlanReply(raw, request, trust, now);
		const { businessBody: _body, ...projection } = full;
		return executionControlPlanReplyProjectionSchema.parse(safe(projection));
	} catch {
		return invalid();
	}
}
/** Root-private reconstruction ONLY; no body is accepted from metadata or a callback. Not an effect grant. */
export function reconstructExecutionControlPlanReply(
	rawProjection: unknown,
	heldRequest: ExecutionControlRequest,
): ExecutionControlPlanReply {
	try {
		const projection = executionControlPlanReplyProjectionSchema.parse(
			safe(rawProjection),
		);
		const { assertion: _assertion, ...businessBody } =
			executionControlRequestSchema.parse(safe(heldRequest, 1024 * 1024));
		return executionControlPlanReplySchema.parse({
			...projection,
			businessBody,
		});
	} catch {
		return invalid();
	}
}
/** Signing primitive only. The actual post-claim DAO producer and one-shot channel are NOT supplied. */
export function signExecutionControlClaimUse(
	raw: unknown,
	privateKey: string,
): ExecutionControlClaimUse {
	try {
		const input = safe(raw);
		if (
			!input ||
			typeof input !== "object" ||
			Array.isArray(input) ||
			"signature" in input ||
			privateKey.length > 4096
		) {
			return invalid();
		}
		const value = executionControlClaimUseSchema.parse({
				...input,
				signature: "A".repeat(86),
			}),
			key = createPrivateKey(privateKey);
		if (key.asymmetricKeyType !== "ed25519") {
			return invalid();
		}
		const { signature: _signature, ...body } = value;
		value.signature = sign(null, executionSignedBytes(body), key).toString(
			"base64url",
		);
		return executionControlClaimUseSchema.parse(value);
	} catch {
		return invalid();
	}
}
/** Pure cross-signature/provenance verification only. NO permit, cache, freshness renewal, dispatch or effect. */
export function verifyExecutionControlUseBundle(
	raw: unknown,
	rawRequest: ExecutionControlUseRequest,
	rawHeldRequest: ExecutionControlRequest,
	rawTrust: ExecutionRegistrationPublicTrust,
	now: number,
): ExecutionControlUseBundle {
	try {
		const bundle = executionControlUseBundleSchema.parse(safe(raw)),
			request = executionControlUseRequestSchema.parse(safe(rawRequest)),
			held = executionControlRequestSchema.parse(
				safe(rawHeldRequest, 1024 * 1024),
			),
			trust = executionRegistrationPublicTrustSchema.parse(
				safe(rawTrust, 1024 * 1024),
			);
		const attestation = bundle.claimUse,
			claim = attestation.claim,
			a = request.executionAssertion;
		if (
			!Number.isSafeInteger(now) ||
			now < request.issuedAt ||
			now >= request.expiresAt ||
			now < attestation.observedAt ||
			now >= attestation.expiresAt ||
			!same(attestation.request, request) ||
			!same(a, held.assertion) ||
			executionControlRequestHash(held) !== a.requestHash
		) {
			return invalid();
		}
		const fullPlan = reconstructExecutionControlPlanReply(
				bundle.planReplyProjection,
				held,
			),
			pr = fullPlan.request;
		const plan = verifyExecutionControlPlanReply(fullPlan, pr, trust, now);
		if (
			pr.mode !== "check" ||
			!same(pr.expectedPlan, {
				operationId: claim.planOperationId,
				planRevision: claim.planRevision,
				planHash: claim.planHash,
			}) ||
			!same(pr.subject, a.pin.subject) ||
			pr.contentHash !== a.contentHash ||
			pr.idempotencyKey !== a.idempotencyKey ||
			pr.controlRequestHash !== a.requestHash ||
			pr.nonce !== request.nonce ||
			pr.issuedAt < request.issuedAt ||
			pr.expiresAt > request.expiresAt ||
			attestation.expiresAt > plan.expiresAt ||
			attestation.sourcePlanReplyHash !==
				executionCanonicalHash("execution-control-plan-reply", plan)
		) {
			return invalid();
		}
		verifyExecutionControlRequest(
			held,
			{
				trust,
				pin: attestation.preClaimPin,
				contentHash: pr.contentHash,
				action: a.action,
				businessBody: plan.businessBody,
			},
			now,
		);
		const ready = a.pin.subject.controllerReadyEvidence;
		const keys = trust.keys.filter(
			(key) =>
				key.status === "active" &&
				key.role === "controller-evidence" &&
				key.issuerId === attestation.platformIssuerId &&
				key.keyId === attestation.keyId &&
				key.keyRevision === attestation.keyRevision &&
				key.registryRevision === attestation.registryRevision,
		);
		if (
			keys.length !== 1 ||
			attestation.backendDeploymentId !== trust.backendDeploymentId ||
			ready.platformIssuerId !== attestation.platformIssuerId ||
			ready.keyId !== attestation.keyId ||
			ready.keyRevision !== attestation.keyRevision ||
			ready.registryRevision !== attestation.registryRevision ||
			bundle.snapshot.platformIssuerId !== attestation.platformIssuerId ||
			bundle.snapshot.keyId !== attestation.keyId ||
			bundle.snapshot.keyRevision !== attestation.keyRevision ||
			bundle.snapshot.registryRevision !== attestation.registryRevision
		) {
			return invalid();
		}
		const snapshot = verifyExecutionRootSnapshot(
			bundle.snapshot,
			{
				version: 2,
				purpose: "execution-recovery",
				audience: "ploy:execution-control:v1",
				pin: attestation.postClaimPin,
				controlRequestHash: a.requestHash,
				nonce: request.nonce,
				issuedAt: request.issuedAt,
				expiresAt: request.expiresAt,
			},
			keys[0],
			now,
		);
		const { signature: readySignature, ...readyBody } = ready,
			{ signature: useSignature, ...useBody } = attestation;
		if (
			attestation.expiresAt > snapshot.expiresAt ||
			attestation.resourceSnapshotHash !==
				executionCanonicalHash(
					"execution-control-resource-snapshot",
					snapshot,
				) ||
			!verifyExecutionSignature(readyBody, readySignature, keys[0].publicKey) ||
			!verifyExecutionSignature(useBody, useSignature, keys[0].publicKey)
		) {
			return invalid();
		}
		const expectedClaimId = executionCanonicalHash(
			"execution-control-claim-id",
			{
				allocationId: a.allocationId,
				attemptId: a.attemptId,
				nonce: a.nonce,
				requestHash: a.requestHash,
			},
		);
		if (claim.id !== expectedClaimId) {
			return invalid();
		}
		if (a.action === "transfer-chunk") {
			if (
				!("chunkBase64" in held.body) ||
				!claim.chunk ||
				claim.chunk.index !== held.body.index ||
				claim.chunk.sha256 !== held.body.chunkSha256 ||
				claim.chunk.encodedBytes !== Buffer.byteLength(held.body.chunkBase64) ||
				claim.chunk.manifestHash !== held.body.transferManifestHash
			) {
				return invalid();
			}
		}
		return bundle;
	} catch {
		return invalid();
	}
}

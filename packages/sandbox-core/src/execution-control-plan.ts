import { createHash, createPrivateKey, sign } from "node:crypto";

import { z } from "zod";

import {
	ExecutionAuthorityError,
	executionCanonicalHash,
	executionSignedBytes,
	parseExecutionJson,
	verifyExecutionSignature,
} from "./execution-authority.js";
import {
	executionAssertionSchema,
	executionControlBusinessBodySchema,
} from "./execution-control.js";
import { currentAuthorizationSubjectSchema } from "./execution-proof-contract.js";
import { executionRegistrationPublicTrustSchema } from "./execution-registration.js";

import type { ExecutionRegistrationPublicTrust } from "./execution-registration.js";

const canonicalSignature = executionAssertionSchema.shape.signature.refine(
	(value) => {
		const bytes = Buffer.from(value, "base64url");
		return bytes.length === 64 && bytes.toString("base64url") === value;
	},
);

const f = executionAssertionSchema.shape;
export const executionControlPlanReferenceSchema = z
	.object({
		operationId: f.idempotencyKey,
		planRevision: f.issuerRevision,
		planHash: f.contentHash,
	})
	.strict();
export const executionControlPlanRequestSchema = z
	.object({
		version: z.literal(2),
		authorityClass: z.literal("platform-control-plan-request"),
		purpose: z.literal("execution-recovery"),
		action: z.literal("read-control-plan"),
		audience: z.string().min(1).max(256),
		platformIssuerId: f.issuerId,
		keyId: f.keyId,
		keyRevision: f.keyRevision,
		registryRevision: f.registryRevision,
		backendDeploymentId: f.issuerId,
		nonce: f.nonce,
		issuedAt: f.issuedAt,
		expiresAt: f.expiresAt,
		requestHash: f.requestHash,
		subject: currentAuthorizationSubjectSchema,
		contentHash: f.contentHash,
		idempotencyKey: f.idempotencyKey,
		controlRequestHash: f.requestHash,
		mode: z.enum(["resolve", "check"]),
		expectedPlan: executionControlPlanReferenceSchema.nullable(),
		signature: canonicalSignature,
	})
	.strict()
	.refine(
		(v) =>
			v.audience === `backend-execution:${v.backendDeploymentId}:v2` &&
			v.expiresAt > v.issuedAt &&
			v.expiresAt - v.issuedAt <= 250 &&
			v.expiresAt <= v.subject.executionExpiresAt &&
			((v.mode === "resolve" && v.expectedPlan === null) ||
				(v.mode === "check" && v.expectedPlan !== null)),
		{ message: "Control plan request binding mismatch" },
	);
export type ExecutionControlPlanRequest = z.infer<
	typeof executionControlPlanRequestSchema
>;
export const executionControlPlanReplySchema = z
	.object({
		version: z.literal(2),
		authorityClass: z.literal("backend-control-plan-response"),
		purpose: z.literal("execution-recovery"),
		action: z.literal("read-control-plan"),
		audience: z.string().min(1).max(256),
		issuerId: f.issuerId,
		issuerRevision: f.issuerRevision,
		keyId: f.keyId,
		keyRevision: f.keyRevision,
		registryRevision: f.registryRevision,
		backendDeploymentId: f.issuerId,
		request: executionControlPlanRequestSchema,
		contentHash: f.contentHash,
		operationId: f.idempotencyKey,
		planRevision: f.issuerRevision,
		planHash: f.contentHash,
		businessBody: executionControlBusinessBodySchema,
		current: z.literal(true),
		state: z.literal("prepared"),
		issuedAt: f.issuedAt,
		expiresAt: f.expiresAt,
		signature: canonicalSignature,
	})
	.strict()
	.superRefine((v, ctx) => {
		const r = v.request,
			s = r.subject,
			b = v.businessBody;
		const actions = [
			"bootstrap-pinned",
			"transfer-chunk",
			"restore",
			"install-current-auth",
			"start-restored",
		] as const;
		const bodySchema =
			executionControlBusinessBodySchema.shape.body.options[
				actions.indexOf(s.executionAction)
			];
		const body = bodySchema?.safeParse(b.body);
		let valid =
			!!body?.success &&
			v.audience === r.audience &&
			v.backendDeploymentId === r.backendDeploymentId &&
			v.contentHash === r.contentHash &&
			v.issuedAt >= r.issuedAt &&
			v.expiresAt > v.issuedAt &&
			v.expiresAt <= r.expiresAt &&
			b.expectedStageReceiptId === s.expectedStageReceiptId &&
			b.runtimeSha256 === s.applicationRuntimeSha256;
		if (
			s.executionAction === "bootstrap-pinned" ||
			s.executionAction === "start-restored"
		) {
			valid =
				valid &&
				"applicationRuntimeSha256" in b.body &&
				b.body.applicationRuntimeSha256 === b.runtimeSha256;
		}
		if (s.executionAction === "install-current-auth") {
			valid =
				valid &&
				"credentialBindingHash" in b.body &&
				b.body.credentialBindingHash === s.credentialBindingHash &&
				b.body.credentialAuthorizationRevision ===
					s.credentialAuthorizationRevision;
		}
		if (s.executionAction === "restore") {
			if (!("backup" in b.body)) {
				valid = false;
			} else {
				const backup = b.body.backup,
					c = backup.context;
				valid =
					valid &&
					c.tenantId === s.tenantId &&
					c.ownerId === s.taskOwnerId &&
					c.taskId === s.taskId &&
					c.conversationId === s.conversationId &&
					c.attemptId !== s.attemptId &&
					c.epoch + 1 === s.epoch &&
					backup.originalBootId !== s.bootId &&
					c.contentHash === r.contentHash;
			}
		}
		if (r.expectedPlan !== null) {
			valid =
				valid &&
				r.expectedPlan.operationId === v.operationId &&
				r.expectedPlan.planRevision === v.planRevision &&
				r.expectedPlan.planHash === v.planHash;
		}
		if (!valid) {
			ctx.addIssue({
				code: "custom",
				message: "Control plan reply binding mismatch",
			});
		}
	});
export type ExecutionControlPlanReply = z.infer<
	typeof executionControlPlanReplySchema
>;
function invalid(): never {
	throw new ExecutionAuthorityError("EXECUTION_CONTROL_PLAN_INVALID");
}
function object(raw: unknown): Record<string, unknown> {
	const value = typeof raw === "string" ? parseExecutionJson(raw) : raw;
	executionSignedBytes(value);
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return invalid();
	}
	return value as Record<string, unknown>;
}
function unsigned<T extends { signature: string }>(v: T): Omit<T, "signature"> {
	const { signature: _signature, ...body } = v;
	return body;
}
function signature(v: unknown, privateKey: string): string {
	if (privateKey.length > 4096) {
		return invalid();
	}
	const key = createPrivateKey(privateKey);
	if (key.asymmetricKeyType !== "ed25519") {
		return invalid();
	}
	return sign(null, executionSignedBytes(v), key).toString("base64url");
}
export function executionControlPlanRequestHash(
	raw: ExecutionControlPlanRequest,
): string {
	const { requestHash: _hash, ...body } = unsigned(
		executionControlPlanRequestSchema.parse(raw),
	);
	return executionCanonicalHash("execution-control-plan-request", body);
}
export function executionControlPlanSemanticHash(
	request: ExecutionControlPlanRequest,
	businessBody: ExecutionControlPlanReply["businessBody"],
): string {
	return createHash("sha256")
		.update(
			executionSignedBytes({
				domain: "ploy-execution:execution-control-request:v2",
				authorityClass: "execution",
				action: request.subject.executionAction,
				businessBody,
			}),
		)
		.digest("hex");
}
export function executionControlPlanHash(
	raw: ExecutionControlPlanReply,
): string {
	const v = executionControlPlanReplySchema.parse(raw),
		r = v.request;
	return executionCanonicalHash("execution-control-plan", {
		operationId: v.operationId,
		planRevision: v.planRevision,
		subject: r.subject,
		contentHash: r.contentHash,
		executionAction: r.subject.executionAction,
		idempotencyKey: r.idempotencyKey,
		controlRequestHash: r.controlRequestHash,
		businessBody: v.businessBody,
	});
}
export function signExecutionControlPlanRequest(
	raw: unknown,
	privateKey: string,
): ExecutionControlPlanRequest {
	try {
		const input = object(raw);
		if ("signature" in input || "requestHash" in input) {
			return invalid();
		}
		const v = executionControlPlanRequestSchema.parse({
			...input,
			requestHash: "0".repeat(64),
			signature: "A".repeat(86),
		});
		v.requestHash = executionControlPlanRequestHash(v);
		v.signature = signature(unsigned(v), privateKey);
		return executionControlPlanRequestSchema.parse(v);
	} catch {
		return invalid();
	}
}
export function signExecutionControlPlanReply(
	raw: unknown,
	privateKey: string,
): ExecutionControlPlanReply {
	try {
		const input = object(raw);
		if ("signature" in input) {
			return invalid();
		}
		const v = executionControlPlanReplySchema.parse({
			...input,
			signature: "A".repeat(86),
		});
		if (
			v.request.controlRequestHash !==
				executionControlPlanSemanticHash(v.request, v.businessBody) ||
			v.planHash !== executionControlPlanHash(v)
		) {
			return invalid();
		}
		v.signature = signature(unsigned(v), privateKey);
		return executionControlPlanReplySchema.parse(v);
	} catch {
		return invalid();
	}
}
function currentTrust(
	raw: ExecutionRegistrationPublicTrust,
	request: ExecutionControlPlanRequest,
) {
	const trust = executionRegistrationPublicTrustSchema.parse(raw),
		s = request.subject;
	if (
		request.backendDeploymentId !== trust.backendDeploymentId ||
		s.organizationId !== trust.organizationId ||
		s.projectId !== trust.projectId ||
		s.trustedBackendOwnerId !== trust.trustedBackendOwnerId ||
		s.backendPrincipalId !== trust.backendPrincipalId ||
		s.allocationIssuerId !== trust.allocationIssuerId ||
		s.controllerReadyEvidence.backendDeploymentId !== trust.backendDeploymentId
	) {
		return invalid();
	}
	const identities = new Set<string>(),
		active = new Set<string>();
	for (const key of trust.keys) {
		const identity = JSON.stringify([
			key.issuerId,
			key.keyId,
			key.keyRevision,
			key.registryRevision,
		]);
		if (identities.has(identity)) {
			return invalid();
		}
		identities.add(identity);
		const name = JSON.stringify([key.issuerId, key.keyId]);
		if (key.status === "active") {
			if (active.has(name)) {
				return invalid();
			}
			active.add(name);
		}
		if (
			trust.keys.some(
				(other) => other.publicKey === key.publicKey && other.role !== key.role,
			)
		) {
			return invalid();
		}
	}
	return trust;
}
function currentKey(
	trust: ExecutionRegistrationPublicTrust,
	role: "platform-request" | "backend-response",
	identity: {
		issuerId: string;
		keyId: string;
		keyRevision: number;
		registryRevision: number;
	},
) {
	const keys = trust.keys.filter(
		(k) =>
			k.status === "active" &&
			k.role === role &&
			k.issuerId === identity.issuerId &&
			k.keyId === identity.keyId &&
			k.keyRevision === identity.keyRevision &&
			k.registryRevision === identity.registryRevision &&
			k.backendDeploymentId === trust.backendDeploymentId &&
			k.organizationId === trust.organizationId &&
			k.projectId === trust.projectId &&
			k.delegationHash === trust.delegationHash,
	);
	if (keys.length !== 1) {
		return invalid();
	}
	return keys[0];
}
export function verifyExecutionControlPlanRequest(
	raw: unknown,
	rawTrust: ExecutionRegistrationPublicTrust,
	now: number,
): ExecutionControlPlanRequest {
	try {
		const v = executionControlPlanRequestSchema.parse(object(raw)),
			trust = currentTrust(rawTrust, v);
		const key = currentKey(trust, "platform-request", {
			...v,
			issuerId: v.platformIssuerId,
		});
		if (
			!Number.isSafeInteger(now) ||
			now < v.issuedAt ||
			now >= v.expiresAt ||
			v.requestHash !== executionControlPlanRequestHash(v) ||
			!verifyExecutionSignature(unsigned(v), v.signature, key.publicKey)
		) {
			return invalid();
		}
		return v;
	} catch {
		return invalid();
	}
}
/** Cryptographic metadata only. Callers must independently resolve the durable plan, current eligibility and original Root budget at every use. */
export function verifyExecutionControlPlanReply(
	raw: unknown,
	rawRequest: ExecutionControlPlanRequest,
	rawTrust: ExecutionRegistrationPublicTrust,
	now: number,
): ExecutionControlPlanReply {
	try {
		const request = verifyExecutionControlPlanRequest(
				rawRequest,
				rawTrust,
				now,
			),
			trust = currentTrust(rawTrust, request),
			v = executionControlPlanReplySchema.parse(object(raw));
		const key = currentKey(trust, "backend-response", v);
		if (
			v.issuerId !== trust.allocationIssuerId ||
			v.issuerRevision !== key.issuerRevision ||
			now < v.issuedAt ||
			now >= v.expiresAt ||
			!executionSignedBytes(v.request).equals(executionSignedBytes(request)) ||
			request.controlRequestHash !==
				executionControlPlanSemanticHash(request, v.businessBody) ||
			v.planHash !== executionControlPlanHash(v) ||
			!verifyExecutionSignature(unsigned(v), v.signature, key.publicKey)
		) {
			return invalid();
		}
		return v;
	} catch {
		return invalid();
	}
}

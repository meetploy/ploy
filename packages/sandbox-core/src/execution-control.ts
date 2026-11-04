import { createHash, createPrivateKey, sign } from "node:crypto";

import { z } from "zod";

import {
	ExecutionAuthorityError,
	executionSignedBytes,
	parseExecutionJson,
	verifyExecutionSignature,
} from "./execution-authority.js";
import { executionRegistrationPublicTrustSchema } from "./execution-registration.js";
import { executionRootAuthorizationPinSchema } from "./execution-root-authorization.js";

import type { ExecutionRegistrationPublicTrust } from "./execution-registration.js";
import type { ExecutionRootAuthorizationPin } from "./execution-root-authorization.js";

const id = z.string().regex(/^[A-Za-z0-9_.:-]{1,200}$/);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const revision = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const time = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const recoveryId = z.string().regex(/^[A-Za-z0-9_:-]{1,160}$/);
const recoveryNonce = z
	.string()
	.length(16)
	.refine((value) => {
		const bytes = Buffer.from(value, "base64");
		return bytes.length === 12 && bytes.toString("base64") === value;
	});
const recoveryTag = z
	.string()
	.length(24)
	.refine((value) => {
		const bytes = Buffer.from(value, "base64");
		return bytes.length === 16 && bytes.toString("base64") === value;
	});
const nonce = z
	.string()
	.regex(/^[A-Za-z0-9_-]{43}$/)
	.refine((value) => {
		const decoded = Buffer.from(value, "base64url");
		return decoded.length === 32 && decoded.toString("base64url") === value;
	});

/** Public frozen recovery binding; no restore key or plaintext ACP identifier. */
export const executionBackupBindingSchema = z
	.object({
		context: z
			.object({
				tenantId: recoveryId,
				ownerId: recoveryId,
				taskId: recoveryId,
				conversationId: recoveryId,
				attemptId: recoveryId,
				epoch: revision,
				generation: recoveryId,
				lastSeq: revision,
				revision: z.string().regex(/^[a-f0-9]{40}$/),
				contentHash: hash,
			})
			.strict(),
		originalBootId: id,
		savedSessionIdHash: hash,
		catalogPublicationReceiptId: id,
		catalogPublicationBoundaryHash: hash,
		envelopeVersion: z.literal(1),
		envelopeManifestSha256: hash,
		ciphertextSha256: hash,
		nonce: recoveryNonce,
		tag: recoveryTag,
	})
	.strict();

export const executionRecoveryChunkBodySchema = z
	.object({
		transferId: id,
		index: z.number().int().min(0).max(255),
		count: z.number().int().min(1).max(256),
		chunkSha256: hash,
		transferManifestHash: hash,
		ciphertextSha256: hash,
		chunkBase64: z
			.string()
			.min(4)
			.max(256 * 1024)
			.refine(
				(value) => Buffer.from(value, "base64").toString("base64") === value,
			),
	})
	.strict()
	.refine(
		(value) =>
			value.index < value.count &&
			createHash("sha256").update(value.chunkBase64, "utf8").digest("hex") ===
				value.chunkSha256,
		{ message: "Chunk index or digest mismatch" },
	);

export const executionRestoreRecoveryBodySchema = z
	.object({
		backup: executionBackupBindingSchema,
		exactPredecessorErasureReceiptId: id,
		transferManifestReceiptId: id,
		savedSessionEnvelopeId: id,
		restoreKeyEnvelopeId: id,
	})
	.strict();

const bodies = {
	"bootstrap-pinned": z
		.object({ bootstrapSha256: hash, applicationRuntimeSha256: hash })
		.strict(),
	"transfer-chunk": executionRecoveryChunkBodySchema,
	restore: executionRestoreRecoveryBodySchema,
	"install-current-auth": z
		.object({
			credentialBindingHash: hash,
			credentialAuthorizationRevision: revision,
			credentialCapsuleSha256: hash,
			credentialCapsuleByteLength: z.number().int().min(1).max(262144),
		})
		.strict(),
	"start-restored": z
		.object({
			savedSessionIdHash: hash,
			applicationRuntimeSha256: hash,
			runnerClaimHash: hash,
		})
		.strict(),
};

export const executionAssertionSchema = z
	.object({
		version: z.literal(2),
		authorityClass: z.literal("execution"),
		purpose: z.literal("execution-recovery"),
		audience: z.literal("ploy:execution-control:v1"),
		issuerId: id,
		issuerRevision: revision,
		keyId: id,
		keyRevision: revision,
		registryRevision: revision,
		allocationId: id,
		attemptId: id,
		epoch: revision,
		bootId: id,
		contentHash: hash,
		idempotencyKey: id,
		requestHash: hash,
		controllerInstanceId: id,
		action: z.enum([
			"bootstrap-pinned",
			"transfer-chunk",
			"restore",
			"install-current-auth",
			"start-restored",
		]),
		scopeHash: hash,
		rootBootId: id,
		credentialBindingHash: hash,
		credentialAuthorizationRevision: revision,
		pin: executionRootAuthorizationPinSchema,
		issuedAt: time,
		expiresAt: time,
		nonce,
		signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/),
	})
	.strict()
	.refine(
		(value) => {
			const subject = value.pin.subject;
			return (
				value.expiresAt > value.issuedAt &&
				value.expiresAt - value.issuedAt <= 30000 &&
				value.expiresAt <= subject.executionExpiresAt &&
				value.action === subject.executionAction &&
				value.allocationId === subject.allocationId &&
				value.attemptId === subject.attemptId &&
				value.epoch === subject.epoch &&
				value.bootId === subject.bootId &&
				value.scopeHash === subject.assignedScopeHash &&
				value.controllerInstanceId === subject.controllerInstanceId &&
				value.rootBootId === subject.rootBootId &&
				value.credentialBindingHash === subject.credentialBindingHash &&
				value.credentialAuthorizationRevision ===
					subject.credentialAuthorizationRevision &&
				value.issuerId === value.pin.issuerId &&
				value.issuerRevision === value.pin.issuerRevision &&
				value.keyRevision === value.pin.keyRevision
			);
		},
		{ message: "Execution assertion scope or lifetime mismatch" },
	);

export const executionControlBusinessBodySchema = z
	.object({
		attemptReceiptId: id,
		expectedStageReceiptId: id,
		runtimeSha256: hash,
		backupBindingHash: hash,
		body: z.union([
			bodies["bootstrap-pinned"],
			bodies["transfer-chunk"],
			bodies.restore,
			bodies["install-current-auth"],
			bodies["start-restored"],
		]),
	})
	.strict();
export const executionControlRequestSchema = executionControlBusinessBodySchema
	.extend({
		assertion: executionAssertionSchema,
	})
	.strict()
	.superRefine((value, context) => {
		const assertion = value.assertion,
			subject = assertion.pin.subject;
		if (
			!bodies[assertion.action].safeParse(value.body).success ||
			value.expectedStageReceiptId !== subject.expectedStageReceiptId ||
			value.runtimeSha256 !== subject.applicationRuntimeSha256
		) {
			context.addIssue({
				code: "custom",
				message: "Fixed control business scope mismatch",
			});
		}
		if (assertion.action === "restore") {
			const result = bodies.restore.safeParse(value.body);
			if (result.success) {
				const backup = result.data.backup,
					captured = backup.context;
				if (
					captured.tenantId !== subject.tenantId ||
					captured.ownerId !== subject.taskOwnerId ||
					captured.taskId !== subject.taskId ||
					captured.conversationId !== subject.conversationId ||
					captured.attemptId === subject.attemptId ||
					captured.epoch + 1 !== subject.epoch ||
					backup.originalBootId === subject.bootId ||
					captured.contentHash !== assertion.contentHash
				) {
					context.addIssue({
						code: "custom",
						message: "Restore predecessor binding mismatch",
					});
				}
			}
		}
		if (assertion.action === "bootstrap-pinned") {
			const result = bodies["bootstrap-pinned"].safeParse(value.body);
			if (
				result.success &&
				result.data.applicationRuntimeSha256 !== value.runtimeSha256
			) {
				context.addIssue({
					code: "custom",
					message: "Bootstrap runtime mismatch",
				});
			}
		}
		if (assertion.action === "install-current-auth") {
			const result = bodies["install-current-auth"].safeParse(value.body);
			if (
				result.success &&
				(result.data.credentialBindingHash !==
					assertion.credentialBindingHash ||
					result.data.credentialAuthorizationRevision !==
						assertion.credentialAuthorizationRevision)
			) {
				context.addIssue({
					code: "custom",
					message: "Credential binding mismatch",
				});
			}
		}
		if (assertion.action === "start-restored") {
			const result = bodies["start-restored"].safeParse(value.body);
			if (
				result.success &&
				result.data.applicationRuntimeSha256 !== value.runtimeSha256
			) {
				context.addIssue({ code: "custom", message: "Start runtime mismatch" });
			}
		}
	});
export type ExecutionControlRequest = z.infer<
	typeof executionControlRequestSchema
>;
export type ExecutionAssertion = z.infer<typeof executionAssertionSchema>;

/** Authenticated-current context MUST be resolved from actual Ploy/Source storage, never request JSON. */
export interface ExecutionControlVerificationContext {
	trust: ExecutionRegistrationPublicTrust;
	pin: ExecutionRootAuthorizationPin;
	contentHash: string;
	action: ExecutionAssertion["action"];
	businessBody: Omit<ExecutionControlRequest, "assertion">;
}

function invalid(): never {
	throw new ExecutionAuthorityError("EXECUTION_CONTROL_INVALID");
}
function object(raw: unknown): Record<string, unknown> {
	const value = typeof raw === "string" ? parseExecutionJson(raw) : raw;
	executionSignedBytes(value);
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return invalid();
	}
	return value as Record<string, unknown>;
}
function unsigned(assertion: ExecutionAssertion) {
	const { signature: _signature, ...value } = assertion;
	return value;
}

/** Frozen FLAT preimage; intentionally NOT executionCanonicalHash's {domain,value} wrapper. */
export function executionControlRequestBytes(
	request: ExecutionControlRequest,
): Buffer {
	const { assertion, ...businessBody } =
		executionControlRequestSchema.parse(request);
	return executionSignedBytes({
		domain: "ploy-execution:execution-control-request:v2",
		action: assertion.action,
		authorityClass: "execution",
		businessBody,
	});
}
export function executionControlRequestHash(
	request: ExecutionControlRequest,
): string {
	return createHash("sha256")
		.update(executionControlRequestBytes(request))
		.digest("hex");
}

/** Pure server-side signing primitive only; no credentials lookup, transport, admission or effect. */
export function signExecutionControlRequest(
	raw: unknown,
	privateKey: string,
): ExecutionControlRequest {
	try {
		const input = object(raw),
			assertion = object(input.assertion);
		if (
			"signature" in assertion ||
			"requestHash" in assertion ||
			privateKey.length > 4096
		) {
			return invalid();
		}
		const request = executionControlRequestSchema.parse({
			...input,
			assertion: {
				...assertion,
				requestHash: "0".repeat(64),
				signature: "A".repeat(86),
			},
		});
		request.assertion.requestHash = executionControlRequestHash(request);
		const key = createPrivateKey(privateKey);
		if (key.asymmetricKeyType !== "ed25519") {
			return invalid();
		}
		request.assertion.signature = sign(
			null,
			executionSignedBytes(unsigned(request.assertion)),
			key,
		).toString("base64url");
		return executionControlRequestSchema.parse(request);
	} catch {
		return invalid();
	}
}

/** Pure verification, NOT a nonce claim, effect permit or live authorization transport. */
export function verifyExecutionControlRequest(
	raw: unknown,
	context: ExecutionControlVerificationContext,
	now: number,
): ExecutionControlRequest {
	try {
		const request = executionControlRequestSchema.parse(object(raw));
		const assertion = request.assertion,
			subject = assertion.pin.subject;
		const trust = executionRegistrationPublicTrustSchema.parse(context.trust);
		const expectedPin = executionRootAuthorizationPinSchema.parse(context.pin);
		const samePin = executionSignedBytes(assertion.pin).equals(
			executionSignedBytes(expectedPin),
		);
		const expectedBusiness = executionControlBusinessBodySchema.parse(
			context.businessBody,
		);
		const { assertion: _assertion, ...businessBody } = request;
		const sameBusiness = executionSignedBytes(businessBody).equals(
			executionSignedBytes(expectedBusiness),
		);
		const keys = trust.keys.filter(
			(key) =>
				key.role === "backend-response" &&
				key.status === "active" &&
				key.issuerId === assertion.issuerId &&
				key.issuerRevision === assertion.issuerRevision &&
				key.keyId === assertion.keyId &&
				key.keyRevision === assertion.keyRevision &&
				key.registryRevision === assertion.registryRevision,
		);
		if (
			!Number.isSafeInteger(now) ||
			now < assertion.issuedAt ||
			now >= assertion.expiresAt ||
			!samePin ||
			keys.length !== 1 ||
			assertion.issuerId !== trust.allocationIssuerId ||
			subject.allocationIssuerId !== trust.allocationIssuerId ||
			subject.organizationId !== trust.organizationId ||
			subject.projectId !== trust.projectId ||
			subject.trustedBackendOwnerId !== trust.trustedBackendOwnerId ||
			subject.backendPrincipalId !== trust.backendPrincipalId ||
			subject.controllerReadyEvidence.backendDeploymentId !==
				trust.backendDeploymentId ||
			assertion.contentHash !== context.contentHash ||
			assertion.action !== context.action ||
			!sameBusiness ||
			assertion.requestHash !== executionControlRequestHash(request) ||
			!verifyExecutionSignature(
				unsigned(assertion),
				assertion.signature,
				keys[0].publicKey,
			)
		) {
			return invalid();
		}
		return request;
	} catch {
		return invalid();
	}
}

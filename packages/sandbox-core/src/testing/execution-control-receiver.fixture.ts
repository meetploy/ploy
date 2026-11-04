import { createPrivateKey, createPublicKey } from "node:crypto";
import { readFileSync } from "node:fs";

import { vi } from "vitest";

import {
	executionCanonicalHash,
	executionSignedBytes,
} from "@/execution-authority.js";
import {
	executionControlPlanHash,
	signExecutionControlPlanReply,
	verifyExecutionControlPlanRequest,
} from "@/execution-control-plan.js";
import { signExecutionControlRequest } from "@/execution-control.js";
import {
	executionAllocationRecordSchema,
	executionAttemptRecordSchema,
	trustedExecutionIssuerSchema,
} from "@/execution-ledger.js";
import {
	signControllerReadyEvidence,
	signExecutionProofResponse,
	verifyPlatformExecutionProofRequest,
} from "@/execution-proof-auth.js";
import {
	initialAdmissionSubjectSchema,
	recoveryAdmissionSubjectSchema,
	executionProofSubjectHash,
} from "@/execution-proof-contract.js";
import { executionRegistrationPublicTrust } from "@/execution-registration.js";

import { executionControlPlanFixture } from "./execution-control-plan.fixture.js";

import type { ExecutionControlPlanReply } from "@/execution-control-plan.js";
import type { ExecutionControlReceiverOptions } from "@/execution-control-receiver.js";
import type { ExecutionAssertion } from "@/execution-control.js";
import type {
	ExecutionLedgerStore,
	ExecutionLedgerScope,
} from "@/execution-ledger.js";

/** Synthetic enrolled Source/Root facts and memory CAS only. No genuine observation, provider or production proof. */
export function executionControlReceiverFixture(
	action: ExecutionAssertion["action"] = "bootstrap-pinned",
) {
	const f = executionControlPlanFixture(action);
	const vector = JSON.parse(
		readFileSync(
			new URL("../execution-proof.vectors.json", import.meta.url),
			"utf8",
		),
	) as {
		requests: { initial: { subject: unknown }; recovery: { subject: unknown } };
	};
	const initial = initialAdmissionSubjectSchema.parse(
			vector.requests.initial.subject,
		),
		recovery = recoveryAdmissionSubjectSchema.parse(
			vector.requests.recovery.subject,
		);
	const key = createPrivateKey({
		key: Buffer.concat([
			Buffer.from("302e020100300506032b657004220420", "hex"),
			Buffer.alloc(32, 0x44),
		]),
		type: "pkcs8",
		format: "der",
	});
	const evidencePrivateKey = key
		.export({ type: "pkcs8", format: "pem" })
		.toString();
	const trust = structuredClone(f.trust),
		evidenceKey = trust.keys.find((k) => k.role === "controller-evidence")!;
	evidenceKey.publicKey = createPublicKey(key)
		.export({ type: "spki", format: "pem" })
		.toString();
	const { signature: _readySignature, ...readyInput } =
		f.request.subject.controllerReadyEvidence;
	readyInput.subject.physicalSandboxId = "_ploy:private-execution:v2:fixture";
	const ready = signControllerReadyEvidence(readyInput, evidencePrivateKey);
	const subject = {
		...f.request.subject,
		...ready.subject,
		expectedStageReceiptId:
			action === "bootstrap-pinned"
				? ready.subject.controllerRegistrationId
				: f.request.subject.expectedStageReceiptId,
		controllerReadyEvidence: ready,
	};
	const pin = { ...f.control.context.pin, subject };
	const businessBody = {
		...f.control.context.businessBody,
		expectedStageReceiptId: subject.expectedStageReceiptId,
	};
	const requestInput = {
		...f.control.input,
		...businessBody,
		assertion: { ...f.control.input.assertion, pin },
	};
	const request = signExecutionControlRequest(
		requestInput,
		f.backendPrivateKey,
	);
	const backend = trust.keys.find((k) => k.role === "backend-response")!,
		platform = trust.keys.find((k) => k.role === "platform-request")!;
	const issuer = trustedExecutionIssuerSchema.parse({
		id: trust.allocationIssuerId,
		organizationId: trust.organizationId,
		projectId: trust.projectId,
		trustedBackendOwnerId: trust.trustedBackendOwnerId,
		backendPrincipalId: trust.backendPrincipalId,
		backendDeploymentId: trust.backendDeploymentId,
		issuerRevision: backend.issuerRevision,
		keyRevision: backend.keyRevision,
		publicKey: backend.publicKey,
		certifiedResourceOwnerScopeHash: f.control.h("owner-scope"),
		status: "active",
		publicMetadata: {
			schemaVersion: 2,
			backendOrigin: "https://source.invalid",
			delegationHash: trust.delegationHash,
			keys: trust.keys,
			requestKeyId: platform.keyId,
			requestPrivateKeyRef: "fixture-platform-secret",
		},
	});
	const allocation = executionAllocationRecordSchema.parse({
		id: initial.allocationId,
		issuerId: initial.allocationIssuerId,
		organizationId: initial.organizationId,
		projectId: initial.projectId,
		trustedBackendOwnerId: initial.trustedBackendOwnerId,
		taskOwnerId: initial.taskOwnerId,
		tenantId: initial.tenantId,
		taskId: initial.taskId,
		logicalSandboxId: "fixture-logical",
		issuerRevisionAtAdmission: backend.issuerRevision,
		issuerKeyRevisionAtAdmission: backend.keyRevision,
		parentContentHash: initial.parentContentHash,
		parentContentRevision: initial.parentContentRevision,
		binding: {
			schemaVersion: 2,
			initial,
			logicalSandboxId: "fixture-logical",
			issuerRevisionAtAdmission: backend.issuerRevision,
			issuerKeyRevisionAtAdmission: backend.keyRevision,
		},
		originalExecutionExpiresAt: initial.executionExpiresAt,
		currentAttemptId: recovery.attemptId,
		casRevision: pin.allocationCasRevision,
		status: "open",
	});
	const stages = {
		"bootstrap-pinned": {
			prior: "controller-install",
			status: "controller-ready",
		},
		"transfer-chunk": { prior: "manifest", status: "restoring" },
		restore: { prior: "manifest", status: "restoring" },
		"install-current-auth": { prior: "restore", status: "restoring" },
		"start-restored": { prior: "auth", status: "auth-installed" },
	} as const;
	const prior = stages[action];
	let attempt = executionAttemptRecordSchema.parse({
		id: recovery.attemptId,
		allocationId: recovery.allocationId,
		organizationId: recovery.organizationId,
		projectId: recovery.projectId,
		sandboxId: "fixture-sandbox",
		physicalSandboxId: ready.subject.physicalSandboxId,
		epoch: recovery.epoch,
		bootId: recovery.bootId,
		assignedScopeHash: ready.subject.assignedScopeHash,
		requestHash: f.control.h("attempt"),
		idempotencyKey: "fixture-attempt",
		provider: "boat",
		providerHandle: "fixture-provider-custody",
		active: true,
		casRevision: pin.attemptCasRevision,
		status: prior.status,
		binding: {
			schemaVersion: 2,
			source: recovery,
			physicalSandboxId: ready.subject.physicalSandboxId,
			assignedScopeHash: ready.subject.assignedScopeHash,
			platformControllerSha256: ready.platformControllerSha256,
		},
		journal: {
			schemaVersion: 2,
			chunks: [],
			controllerReadyEvidence: ready,
			slots: {
				...(action !== "bootstrap-pinned"
					? {
							[prior.prior]: {
								requestHash: f.control.h("prior"),
								idempotencyKey: "fixture-prior",
								state: "committed",
								receiptId: subject.expectedStageReceiptId,
								completedAt: 2100,
							},
						}
					: {}),
				create: {
					requestHash: f.control.h("create"),
					idempotencyKey: "fixture-create",
					state: "committed",
					receiptId: businessBody.attemptReceiptId,
					completedAt: 2100,
				},
				"controller-install": {
					requestHash: f.control.h("controller"),
					idempotencyKey: "fixture-controller",
					state: "committed",
					receiptId: ready.subject.controllerRegistrationId,
					completedAt: 2100,
					evidenceHash: executionCanonicalHash(
						"controller-ready-evidence",
						ready,
					),
				},
			},
		},
	});
	const scope: ExecutionLedgerScope = {
		allocationId: allocation.id,
		organizationId: allocation.organizationId,
		projectId: allocation.projectId,
	};
	let wall = 2200,
		mono = 0,
		active = false,
		lost = false,
		tail = Promise.resolve();
	const hooks = {
		beforeWrite: (): void => undefined,
		afterProof: (): void => undefined,
		afterPlan: (): void => undefined,
		planLifetimeMs: 250,
		proofLifetimeMs: 30000,
	};
	const assertLock = () => {
		if (!active || lost) {
			throw new Error("PUBLIC synthetic lock lost");
		}
	};
	const store: ExecutionLedgerStore = {
		assertAllocationLock: () => assertLock(),
		withAllocationLock: async (_scope, run) => {
			const prior = tail;
			let release!: () => void;
			tail = new Promise((resolve) => {
				release = resolve;
			});
			await prior;
			active = true;
			try {
				return await run();
			} finally {
				active = false;
				release();
			}
		},
		issuer: vi.fn(async () => {
			assertLock();
			return structuredClone(issuer);
		}),
		allocation: vi.fn(async () => {
			assertLock();
			return structuredClone(allocation);
		}),
		attempt: vi.fn(async () => {
			assertLock();
			return structuredClone(attempt);
		}),
		reserveInitial: vi.fn(async () => {
			throw new Error("unexpected allocation");
		}),
		reserveNext: vi.fn(async () => {
			throw new Error("unexpected allocation");
		}),
		updateAttempt: vi.fn(async (_scope, cas, next, admission) => {
			assertLock();
			admission?.();
			hooks.beforeWrite();
			assertLock();
			admission?.();
			if (cas !== attempt.casRevision) {
				throw new Error("PUBLIC synthetic stale CAS");
			}
			attempt = executionAttemptRecordSchema.parse(next);
			allocation.status = "held";
			admission?.();
		}),
	};
	const transport = vi.fn<typeof fetch>(async (url, init) => {
		const raw = JSON.parse(String(init?.body));
		const currentTrust = executionRegistrationPublicTrust(issuer);
		if (String(url).endsWith("/control-plan")) {
			const planRequest = verifyExecutionControlPlanRequest(
				raw,
				currentTrust,
				wall,
			);
			if (
				!executionSignedBytes(planRequest.subject).equals(
					executionSignedBytes(subject),
				)
			) {
				throw new Error("PUBLIC synthetic Source subject differs");
			}
			const reply = {
				...f.replyInput,
				request: planRequest,
				contentHash: planRequest.contentHash,
				businessBody: structuredClone(businessBody),
				issuedAt: wall,
				expiresAt: Math.min(planRequest.expiresAt, wall + hooks.planLifetimeMs),
			};
			reply.planHash = executionControlPlanHash({
				...reply,
				signature: "A".repeat(86),
			} as ExecutionControlPlanReply);
			const signed = signExecutionControlPlanReply(reply, f.backendPrivateKey);
			hooks.afterPlan();
			return Response.json(signed);
		}
		const proofRequest = verifyPlatformExecutionProofRequest(
			raw,
			currentTrust,
			wall,
		);
		if (proofRequest.action !== "current-authorization") {
			throw new Error("PUBLIC synthetic wrong proof action");
		}
		const proof = signExecutionProofResponse(
			{
				version: 2,
				authorityClass: "backend-proof-response",
				issuerId: issuer.id,
				issuerRevision: backend.issuerRevision,
				keyId: backend.keyId,
				keyRevision: backend.keyRevision,
				registryRevision: backend.registryRevision,
				backendDeploymentId: issuer.backendDeploymentId,
				purpose: "execution-recovery",
				audience: proofRequest.audience,
				nonce: proofRequest.nonce,
				requestHash: proofRequest.requestHash,
				subjectHash: executionProofSubjectHash(proofRequest),
				issuedAt: wall,
				expiresAt: Math.min(
					proofRequest.expiresAt,
					wall + hooks.proofLifetimeMs,
				),
				action: "current-authorization",
				subject: proofRequest.subject,
				proof: {
					current: true,
					ownerRevision: pin.ownerRevision,
					repositoryAuthorizationRevision: pin.repositoryAuthorizationRevision,
					credentialAuthorizationRevision:
						subject.credentialAuthorizationRevision,
					configurationPolicyRevision: pin.configurationPolicyRevision,
					credentialBindingHash: subject.credentialBindingHash,
					policyPublicationHash: pin.policyPublicationHash,
					applicationRuntimeSha256: subject.applicationRuntimeSha256,
					controllerReadyEvidenceHash: executionCanonicalHash(
						"controller-ready-evidence",
						ready,
					),
					expectedStageReceiptId: subject.expectedStageReceiptId,
				},
			},
			f.backendPrivateKey,
		);
		hooks.afterProof();
		return Response.json(proof);
	});
	const options: ExecutionControlReceiverOptions = {
		store,
		transport,
		clock: () => wall,
		monotonic: () => mono,
		loadRequestSigner: vi.fn(async () => ({
			issuerId: platform.issuerId,
			keyId: platform.keyId,
			keyRevision: platform.keyRevision,
			registryRevision: platform.registryRevision,
			privateKey: f.platformPrivateKey,
		})),
	};
	return {
		request,
		requestInput,
		options,
		issuer,
		allocation,
		scope,
		attempt: () => attempt,
		replaceAttempt: (next: typeof attempt) => {
			attempt = next;
		},
		transport,
		hooks,
		advance: (ms: number) => {
			wall += ms;
			mono += ms;
		},
		loseLock: () => {
			lost = true;
		},
		active: () => active,
		sourceBusiness: businessBody,
		backendPrivateKey: f.backendPrivateKey,
	};
}

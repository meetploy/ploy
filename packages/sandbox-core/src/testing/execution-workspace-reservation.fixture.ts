import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

import { vi } from "vitest";

import { deriveInitialExecutionAdmission } from "@/execution-admission.js";
import {
	executionCanonicalHash,
	executionSignedBytes,
} from "@/execution-authority.js";
import {
	executionAllocationRecordSchema,
	executionAttemptRecordSchema,
	trustedExecutionIssuerSchema,
	PRIVATE_EXECUTION_SANDBOX_PREFIX,
} from "@/execution-ledger.js";
import {
	signExecutionProofResponse,
	verifyPlatformExecutionProofRequest,
} from "@/execution-proof-auth.js";
import { executionProofSubjectHash } from "@/execution-proof-contract.js";
import { executionRegistrationPublicTrust } from "@/execution-registration.js";
import { deriveWorkspaceRecoveryExecutionAdmission } from "@/execution-workspace-admission.js";

import { executionControlPlanFixture } from "./execution-control-plan.fixture.js";

import type { ExecutionLedgerStore } from "@/execution-ledger.js";
import type { ExecutionWorkspaceRecoveryAdmissionDescriptor } from "@/execution-workspace-admission.js";
import type { ExecutionWorkspaceReservationOptions } from "@/execution-workspace-reservation.js";

/** Owned synthetic Source proof and memory rows ONLY; not a genuine archive, erasure or provider proof. */
export function executionWorkspaceReservationFixture(at = Date.now()) {
	const seed = executionControlPlanFixture(),
		trust = structuredClone(seed.trust),
		prefix = `workspace-${randomUUID()}`;
	const input = JSON.parse(
		readFileSync(
			new URL("../execution-workspace-admission.vectors.json", import.meta.url),
			"utf8",
		),
	) as { input: ExecutionWorkspaceRecoveryAdmissionDescriptor };
	const descriptor = structuredClone(input.input);
	const org = `${prefix}-org`,
		project = `${prefix}-project`,
		issuerId = `${prefix}-issuer`;
	Object.assign(trust, {
		organizationId: org,
		projectId: project,
		allocationIssuerId: issuerId,
	});
	for (const key of trust.keys) {
		Object.assign(key, {
			organizationId: org,
			projectId: project,
			...(key.role === "backend-response" ? { issuerId } : {}),
		});
	}
	const backend = trust.keys.find((k) => k.role === "backend-response")!,
		platform = trust.keys.find((k) => k.role === "platform-request")!;
	Object.assign(descriptor.initial.enrollment, {
		organizationId: org,
		projectId: project,
		allocationIssuerId: issuerId,
		backendDeploymentId: trust.backendDeploymentId,
		trustedBackendOwnerId: trust.trustedBackendOwnerId,
		backendPrincipalId: trust.backendPrincipalId,
		delegationHash: trust.delegationHash,
		backendResponseSigner: {
			role: "backend-response",
			issuerId,
			keyId: backend.keyId,
			issuerRevisionAtAdmission: backend.issuerRevision,
			keyRevisionAtAdmission: backend.keyRevision,
			registryRevisionAtAdmission: backend.registryRevision,
		},
	});
	Object.assign(descriptor.initial.actor, {
		taskId: `${prefix}-task`,
		attemptId: `${prefix}-old`,
		reservedBootId: `${prefix}-old-boot`,
		logicalSandboxId: `${prefix}-logical`,
	});
	descriptor.initial.original.executionExpiresAt = at + 300000;
	descriptor.initial.funding.taskId = descriptor.initial.actor.taskId;
	descriptor.funding.taskId = descriptor.initial.actor.taskId;
	descriptor.resumeRecordId = `${prefix}-resume`;
	descriptor.committedRecoveryReceiptId = `${prefix}-committed`;
	descriptor.proposed = {
		attemptId: `${prefix}-new`,
		epoch: 2,
		reservedBootId: `${prefix}-new-boot`,
	};
	descriptor.predecessor = {
		attemptId: descriptor.initial.actor.attemptId,
		epoch: 1,
		bootId: descriptor.initial.actor.reservedBootId,
		erasureReceiptId: `${prefix}-positive-erase`,
	};
	const initial = deriveInitialExecutionAdmission(descriptor.initial),
		derived = deriveWorkspaceRecoveryExecutionAdmission(descriptor);
	const issuer = trustedExecutionIssuerSchema.parse({
		id: issuerId,
		organizationId: org,
		projectId: project,
		trustedBackendOwnerId: trust.trustedBackendOwnerId,
		backendPrincipalId: trust.backendPrincipalId,
		backendDeploymentId: trust.backendDeploymentId,
		issuerRevision: backend.issuerRevision,
		keyRevision: backend.keyRevision,
		publicKey: backend.publicKey,
		certifiedResourceOwnerScopeHash: "a".repeat(64),
		status: "active",
		publicMetadata: {
			schemaVersion: 2,
			backendOrigin: "https://source.invalid",
			delegationHash: trust.delegationHash,
			keys: trust.keys,
			requestKeyId: platform.keyId,
			requestPrivateKeyRef: "fixture-key",
		},
	});
	const parent = executionAllocationRecordSchema.parse({
		id: initial.allocationId,
		issuerId,
		organizationId: org,
		projectId: project,
		trustedBackendOwnerId: initial.subject.trustedBackendOwnerId,
		taskOwnerId: initial.subject.taskOwnerId,
		tenantId: initial.subject.tenantId,
		taskId: initial.subject.taskId,
		logicalSandboxId: descriptor.initial.actor.logicalSandboxId,
		issuerRevisionAtAdmission: backend.issuerRevision,
		issuerKeyRevisionAtAdmission: backend.keyRevision,
		parentContentHash: initial.parentContentHash,
		parentContentRevision: initial.subject.parentContentRevision,
		binding: {
			schemaVersion: 2,
			initial: initial.subject,
			logicalSandboxId: descriptor.initial.actor.logicalSandboxId,
			issuerRevisionAtAdmission: backend.issuerRevision,
			issuerKeyRevisionAtAdmission: backend.keyRevision,
		},
		originalExecutionExpiresAt: initial.subject.executionExpiresAt,
		currentAttemptId: initial.subject.attemptId,
		casRevision: 1,
		status: "open",
	});
	const physical = PRIVATE_EXECUTION_SANDBOX_PREFIX + randomUUID();
	const plan = {
		provider: "boat" as const,
		image: "SYNTHETIC-private-controller",
		platformControllerSha256: "b".repeat(64),
		configurationPolicyRevision:
			descriptor.initial.policy.configurationPolicyRevision,
		policyPublicationHash: descriptor.initial.policy.policyPublicationHash,
	};
	const previous = executionAttemptRecordSchema.parse({
		id: initial.subject.attemptId,
		allocationId: parent.id,
		organizationId: org,
		projectId: project,
		sandboxId: `${prefix}-sandbox`,
		physicalSandboxId: physical,
		epoch: 1,
		bootId: initial.subject.bootId,
		assignedScopeHash: "a".repeat(64),
		requestHash: "c".repeat(64),
		idempotencyKey: "first",
		provider: "boat",
		providerHandle: null,
		active: false,
		casRevision: 2,
		status: "erased",
		binding: {
			schemaVersion: 2,
			source: initial.subject,
			physicalSandboxId: physical,
			assignedScopeHash: "a".repeat(64),
			platformControllerSha256: plan.platformControllerSha256,
		},
		journal: {
			schemaVersion: 2,
			chunks: [],
			slots: {
				erase: {
					requestHash: "d".repeat(64),
					idempotencyKey: "erase",
					state: "committed",
					receiptId: descriptor.predecessor.erasureReceiptId,
					evidenceHash: "e".repeat(64),
					completedAt: at - 1,
					providerOperationId: "SYNTHETIC-completed-delete",
				},
			},
		},
	});
	const scope = {
			organizationId: org,
			projectId: project,
			allocationId: parent.id,
		},
		attempts = new Map([[previous.id, previous]]);
	let wall = at,
		mono = 0,
		active = false,
		lost = false,
		tail = Promise.resolve(),
		funded = true;
	const hooks = {
		afterProof: (): void => undefined,
		beforeBirth: (): void => undefined,
	};
	const assertLock = () => {
		if (!active || lost) {
			throw new Error("SYNTHETIC lost lock");
		}
	};
	const store: ExecutionLedgerStore = {
		assertAllocationLock: () => assertLock(),
		withAllocationLock: async (_scope, run) => {
			const prior = tail;
			let release!: () => void;
			tail = new Promise((done) => {
				release = done;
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
			return structuredClone(parent);
		}),
		attempt: vi.fn(async (_scope, id) => {
			assertLock();
			return attempts.has(id) ? structuredClone(attempts.get(id)!) : null;
		}),
		reserveInitial: vi.fn(async () => {
			throw new Error("unexpected initial admission");
		}),
		reserveNext: vi.fn(async (_scope, cas, next, _storage, guard) => {
			assertLock();
			guard?.();
			hooks.beforeBirth();
			guard?.();
			if (
				cas !== parent.casRevision ||
				parent.currentAttemptId !== previous.id
			) {
				throw new Error("stale CAS");
			}
			attempts.set(next.id, executionAttemptRecordSchema.parse(next));
			parent.casRevision++;
			parent.currentAttemptId = next.id;
			guard?.();
		}),
		updateAttempt: vi.fn(async () => {
			throw new Error("unexpected update");
		}),
	};
	const transport = vi.fn<typeof fetch>(async (_url, init) => {
		const request = verifyPlatformExecutionProofRequest(
			JSON.parse(String(init?.body)),
			executionRegistrationPublicTrust(issuer),
			wall,
		);
		if (
			!funded ||
			request.action !== "recovery-admission" ||
			!executionSignedBytes(request.subject).equals(
				executionSignedBytes(derived.subject),
			)
		) {
			throw new Error("SYNTHETIC Source current admission denied");
		}
		const response = signExecutionProofResponse(
			{
				version: 2,
				authorityClass: "backend-proof-response",
				issuerId,
				issuerRevision: backend.issuerRevision,
				keyId: backend.keyId,
				keyRevision: backend.keyRevision,
				registryRevision: backend.registryRevision,
				backendDeploymentId: trust.backendDeploymentId,
				purpose: "execution-recovery",
				action: "recovery-admission",
				audience: request.audience,
				nonce: request.nonce,
				requestHash: request.requestHash,
				subjectHash: executionProofSubjectHash(request),
				subject: request.subject,
				issuedAt: wall,
				expiresAt: request.expiresAt,
				proof: {
					current: true,
					ownerRevision: 1,
					repositoryAuthorizationRevision: 1,
					credentialAuthorizationRevision: 1,
					configurationPolicyRevision: plan.configurationPolicyRevision,
					credentialBindingHash: executionCanonicalHash(
						"fixture-workspace-credential",
						{ owner: initial.subject.taskOwnerId },
					),
					policyPublicationHash: plan.policyPublicationHash,
					applicationRuntimeSha256: derived.subject.applicationRuntimeSha256,
					admissionReceiptId: derived.subject.committedRecoveryReceiptId,
					reservationId: derived.subject.reservationId,
					originalExecutionExpiresAt: derived.subject.executionExpiresAt,
					parentContentHash: derived.subject.parentContentHash,
					parentContentRevision: derived.subject.parentContentRevision,
					committedRecoveryReceiptId:
						derived.subject.committedRecoveryReceiptId,
					predecessorErasureReceiptId:
						derived.subject.predecessorErasureReceiptId,
					funding: {
						kind: "recovery",
						heldSandbox: true,
						heldTurn: false,
						dailyTurnDebit: 0,
						sandboxReservationId: derived.subject.reservationId,
						turnReservationId: null,
					},
				},
			},
			seed.backendPrivateKey,
		);
		hooks.afterProof();
		return Response.json(response);
	});
	const options: ExecutionWorkspaceReservationOptions = {
		store,
		clock: () => wall,
		monotonic: () => mono,
		transport,
		loadRequestSigner: vi.fn(async () => ({
			issuerId: platform.issuerId,
			keyId: platform.keyId,
			keyRevision: platform.keyRevision,
			registryRevision: platform.registryRevision,
			privateKey: seed.platformPrivateKey,
		})),
		loadPlan: vi.fn(async () => plan),
	};
	return {
		descriptor,
		derived,
		initial,
		issuer,
		parent,
		previous,
		scope,
		attempts,
		plan,
		options,
		hooks,
		transport,
		advance: (ms: number) => {
			wall += ms;
			mono += ms;
		},
		loseLock: () => {
			lost = true;
		},
		setFunded: (value: boolean) => {
			funded = value;
		},
		at,
	};
}

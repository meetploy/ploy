import { z } from "zod";

import {
	isCanonicalExecutionPublicKey,
	executionCanonicalHash,
	ExecutionAuthorityError,
} from "./execution-authority.js";
import {
	executionControlClaimsSchema,
	executionControlStage,
} from "./execution-control-claim-contract.js";
import {
	executionInitialJournalSchema,
	assertExecutionInitialJournalBinding,
} from "./execution-initial-journal.js";
import {
	executionAuthorityKeySchema,
	initialAdmissionSubjectSchema,
	recoveryAdmissionSubjectSchema,
	controllerReadyEvidenceSchema,
} from "./execution-proof-contract.js";
import { executionRootTransportJournalSchema } from "./execution-root-custody.js";
import {
	executionWorkspaceRecoveryAdmissionDescriptorSchema,
	verifyWorkspaceRecoveryAdmissionSubject,
} from "./execution-workspace-admission.js";

const id = z.string().regex(/^[A-Za-z0-9_.:-]{1,200}$/);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const revision = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const time = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
export const PRIVATE_EXECUTION_SANDBOX_PREFIX = "_ploy:private-execution:v2:";

export const trustedExecutionIssuerSchema = z
	.object({
		id,
		organizationId: id,
		projectId: id,
		trustedBackendOwnerId: id,
		backendPrincipalId: id,
		backendDeploymentId: id,
		issuerRevision: revision,
		keyRevision: revision,
		publicKey: z.string().refine(isCanonicalExecutionPublicKey),
		certifiedResourceOwnerScopeHash: hash,
		status: z.enum(["active", "revoked"]),
		publicMetadata: z
			.object({
				schemaVersion: z.literal(2),
				backendOrigin: z
					.string()
					.max(2048)
					.refine((value) => {
						try {
							const url = new URL(value);
							return (
								url.protocol === "https:" &&
								!url.username &&
								!url.password &&
								!url.search &&
								!url.hash &&
								url.pathname === "/"
							);
						} catch {
							return false;
						}
					}),
				delegationHash: hash,
				keys: z.array(executionAuthorityKeySchema).min(1).max(64),
				requestKeyId: id,
				requestPrivateKeyRef: id,
			})
			.strict(),
	})
	.strict()
	.superRefine((value, context) => {
		const matching = value.publicMetadata.keys.filter(
			(key) =>
				key.role === "backend-response" &&
				key.issuerId === value.id &&
				key.issuerRevision === value.issuerRevision &&
				key.keyRevision === value.keyRevision &&
				key.publicKey === value.publicKey,
		);
		if (
			matching.length !== 1 ||
			value.publicMetadata.keys.some(
				(key) =>
					key.organizationId !== value.organizationId ||
					key.projectId !== value.projectId ||
					key.backendDeploymentId !== value.backendDeploymentId ||
					key.delegationHash !== value.publicMetadata.delegationHash,
			)
		) {
			context.addIssue({
				code: "custom",
				message: "Issuer/public key metadata scope mismatch",
			});
		}
	});

export const executionAllocationBindingSchema = z
	.object({
		schemaVersion: z.literal(2),
		initial: initialAdmissionSubjectSchema,
		logicalSandboxId: id,
		issuerRevisionAtAdmission: revision,
		issuerKeyRevisionAtAdmission: revision,
	})
	.strict();
export const executionAllocationRecordSchema = z
	.object({
		id,
		issuerId: id,
		organizationId: id,
		projectId: id,
		trustedBackendOwnerId: id,
		taskOwnerId: id,
		tenantId: id,
		taskId: id,
		logicalSandboxId: id,
		issuerRevisionAtAdmission: revision,
		issuerKeyRevisionAtAdmission: revision,
		parentContentHash: hash,
		parentContentRevision: revision,
		binding: executionAllocationBindingSchema,
		originalExecutionExpiresAt: time,
		currentAttemptId: id.nullable(),
		casRevision: revision,
		status: z.enum(["open", "held", "closed"]),
	})
	.strict()
	.superRefine((value, context) => {
		const initial = value.binding.initial;
		if (
			value.id !== initial.allocationId ||
			value.issuerId !== initial.allocationIssuerId ||
			value.organizationId !== initial.organizationId ||
			value.projectId !== initial.projectId ||
			value.trustedBackendOwnerId !== initial.trustedBackendOwnerId ||
			value.taskOwnerId !== initial.taskOwnerId ||
			value.tenantId !== initial.tenantId ||
			value.taskId !== initial.taskId ||
			value.logicalSandboxId !== value.binding.logicalSandboxId ||
			value.originalExecutionExpiresAt !== initial.executionExpiresAt ||
			value.parentContentHash !== initial.parentContentHash ||
			value.parentContentRevision !== initial.parentContentRevision ||
			value.issuerRevisionAtAdmission !==
				value.binding.issuerRevisionAtAdmission ||
			value.issuerKeyRevisionAtAdmission !==
				value.binding.issuerKeyRevisionAtAdmission
		) {
			context.addIssue({
				code: "custom",
				message: "Immutable allocation binding differs from indexed scope",
			});
		}
	});

export const executionStageNameSchema = z.enum([
	"create",
	"controller-install",
	"application-bootstrap",
	"manifest",
	"restore",
	"auth",
	"start",
	"load",
	"publication",
	"stop",
	"erase",
]);
export type ExecutionStageName = z.infer<typeof executionStageNameSchema>;
export const executionJournalSlotSchema = z
	.object({
		requestHash: hash,
		idempotencyKey: id,
		state: z.enum(["intent", "unknown", "committed", "failed"]),
		receiptId: id.optional(),
		providerOperationId: id.optional(),
		acceptedAt: time.optional(),
		completedAt: time.optional(),
		evidenceHash: hash.optional(),
	})
	.strict();
export const executionAttemptJournalSchema = z
	.object({
		schemaVersion: z.literal(2),
		initialLifecycle: z.lazy(() => executionInitialJournalSchema).optional(),
		controlClaims: executionControlClaimsSchema.optional(),
		rootTransport: z.lazy(() => executionRootTransportJournalSchema).optional(),
		recoveryAdmissionV3:
			executionWorkspaceRecoveryAdmissionDescriptorSchema.optional(),
		controllerReadyEvidence: controllerReadyEvidenceSchema.optional(),
		creation: z.lazy(() => executionCreationContextSchema).optional(),
		slots: z.partialRecord(
			executionStageNameSchema,
			executionJournalSlotSchema,
		),
		chunks: z
			.array(
				z
					.object({
						index: z.number().int().min(0).max(255),
						sha256: hash,
						bytes: z.number().int().min(1).max(262144),
					})
					.strict(),
			)
			.max(256),
	})
	.strict()
	.refine(
		(value) =>
			new Set(value.chunks.map((chunk) => chunk.index)).size ===
			value.chunks.length,
		{ message: "Duplicate recovery chunk journal index" },
	);
export const executionAttemptBindingSchema = z
	.object({
		schemaVersion: z.literal(2),
		source: z.union([
			initialAdmissionSubjectSchema,
			recoveryAdmissionSubjectSchema,
		]),
		physicalSandboxId: id.refine((value) =>
			value.startsWith(PRIVATE_EXECUTION_SANDBOX_PREFIX),
		),
		assignedScopeHash: hash,
		platformControllerSha256: hash,
	})
	.strict();
export const executionAttemptRecordSchema = z
	.object({
		id,
		allocationId: id,
		organizationId: id,
		projectId: id,
		sandboxId: id,
		physicalSandboxId: id,
		epoch: revision,
		bootId: id,
		assignedScopeHash: hash,
		requestHash: hash,
		idempotencyKey: id,
		provider: id,
		providerHandle: id.nullable(),
		active: z.boolean(),
		casRevision: revision,
		status: z.enum([
			"reserved",
			"allocating",
			"controller-ready",
			"restoring",
			"auth-installed",
			"starting",
			"ready",
			"stopping",
			"erasing",
			"erased",
			"unknown",
			"failed",
		]),
		binding: executionAttemptBindingSchema,
		journal: executionAttemptJournalSchema,
	})
	.strict()
	.superRefine((value, context) => {
		const source = value.binding.source;
		try {
			assertExecutionInitialJournalBinding(value);
		} catch {
			context.addIssue({
				code: "custom",
				message: "Initial lifecycle journal differs from actual attempt",
			});
		}
		const custody = value.journal.rootTransport;
		if (custody) {
			const target = custody.target,
				ready = value.journal.controllerReadyEvidence,
				install = value.journal.slots["controller-install"];
			if (
				custody.provider !== value.provider ||
				custody.providerHandle !== value.providerHandle ||
				target.organizationId !== value.organizationId ||
				target.projectId !== value.projectId ||
				target.allocationId !== value.allocationId ||
				target.attemptId !== value.id ||
				target.epoch !== value.epoch ||
				target.bootId !== value.bootId ||
				target.physicalSandboxId !== value.physicalSandboxId ||
				target.assignedScopeHash !== value.assignedScopeHash ||
				target.platformControllerSha256 !==
					value.binding.platformControllerSha256 ||
				target.originalExecutionExpiresAt !== source.executionExpiresAt ||
				!ready ||
				install?.state !== "committed" ||
				value.journal.slots.create?.state !== "committed" ||
				custody.controllerInstallRequestHash !== install.requestHash ||
				target.rootBootId !== ready.subject.rootBootId ||
				target.controllerInstanceId !== ready.subject.controllerInstanceId ||
				("prepared" in custody &&
					custody.prepared &&
					(custody.prepared.context.registration.controllerRegistrationId !==
						ready.subject.controllerRegistrationId ||
						custody.prepared.context.registration.registrationRevision !==
							ready.registrationRevision ||
						custody.prepared.context.registration.backendDeploymentId !==
							ready.backendDeploymentId))
			) {
				context.addIssue({
					code: "custom",
					message:
						"Root transport custody differs from actual immutable attempt/controller",
				});
			}
		}
		if (value.journal.recoveryAdmissionV3 !== undefined) {
			try {
				verifyWorkspaceRecoveryAdmissionSubject(
					value.journal.recoveryAdmissionV3,
					source,
				);
			} catch {
				context.addIssue({
					code: "custom",
					message:
						"Workspace recovery descriptor differs from the actual attempt subject",
				});
			}
		}
		for (const claim of value.journal.controlClaims ?? []) {
			const stage = executionControlStage[claim.action];
			const slot = stage ? value.journal.slots[stage] : undefined;
			const chunk =
				claim.chunk &&
				value.journal.chunks.find(
					(entry) => entry.index === claim.chunk?.index,
				);
			const ready = value.journal.controllerReadyEvidence;
			if (
				!ready ||
				value.journal.slots["controller-install"]?.state !== "committed" ||
				claim.controllerInstanceId !== ready.subject.controllerInstanceId ||
				claim.rootBootId !== ready.subject.rootBootId ||
				claim.scopeHash !== value.assignedScopeHash ||
				claim.claimCasRevision > value.casRevision ||
				claim.authorityExpiresAt > source.executionExpiresAt ||
				(stage !== null &&
					(!slot ||
						slot.requestHash !== claim.requestHash ||
						slot.idempotencyKey !== claim.idempotencyKey ||
						slot.state !== claim.state ||
						(claim.state === "committed" &&
							(slot.receiptId !== claim.receiptId ||
								slot.evidenceHash !== claim.evidenceHash ||
								slot.completedAt !== claim.completedAt)))) ||
				(stage === null &&
					claim.state === "committed" &&
					(!chunk ||
						chunk.sha256 !== claim.chunk?.sha256 ||
						chunk.bytes !== claim.chunk?.encodedBytes))
			) {
				context.addIssue({
					code: "custom",
					message:
						"Control claim differs from persisted scope, CAS or stage receipt",
				});
			}
		}
		const creation = value.journal.creation;
		if (
			creation &&
			(creation.absoluteExpiresAt !== source.executionExpiresAt ||
				creation.recipe.platformControllerSha256 !==
					value.binding.platformControllerSha256 ||
				value.journal.slots.create?.requestHash !== creation.requestHash)
		) {
			context.addIssue({
				code: "custom",
				message: "Create intent differs from immutable attempt",
			});
		}
		const evidence = value.journal.controllerReadyEvidence;
		if (evidence) {
			const install = value.journal.slots["controller-install"];
			const subject = evidence.subject;
			if (
				!install ||
				install.state !== "committed" ||
				install.receiptId !== subject.controllerRegistrationId ||
				install.evidenceHash !==
					executionCanonicalHash("controller-ready-evidence", evidence) ||
				evidence.platformControllerSha256 !==
					value.binding.platformControllerSha256 ||
				subject.physicalSandboxId !== value.physicalSandboxId ||
				subject.assignedScopeHash !== value.assignedScopeHash ||
				Object.entries(source).some(
					([field, expected]) =>
						field in subject &&
						subject[field as keyof typeof subject] !== expected,
				)
			) {
				context.addIssue({
					code: "custom",
					message:
						"Controller evidence differs from committed attempt/installation",
				});
			}
		}
		if (
			value.id !== source.attemptId ||
			value.allocationId !== source.allocationId ||
			value.organizationId !== source.organizationId ||
			value.projectId !== source.projectId ||
			value.epoch !== source.epoch ||
			value.bootId !== source.bootId ||
			value.physicalSandboxId !== value.binding.physicalSandboxId ||
			value.assignedScopeHash !== value.binding.assignedScopeHash ||
			value.active !== (value.status !== "erased")
		) {
			context.addIssue({
				code: "custom",
				message: "Attempt/unknown-hold binding differs from indexed scope",
			});
		}
	});

export type TrustedExecutionIssuer = z.infer<
	typeof trustedExecutionIssuerSchema
>;
export type ExecutionAllocationRecord = z.infer<
	typeof executionAllocationRecordSchema
>;
export type ExecutionAttemptRecord = z.infer<
	typeof executionAttemptRecordSchema
>;
export type ExecutionJournalSlot = z.infer<typeof executionJournalSlotSchema>;
export interface ExecutionLedgerScope {
	organizationId: string;
	projectId: string;
	allocationId: string;
}

/** Persistence only, NEVER permission. Every operation/control still needs live signed source proof. */
export interface ExecutionLedgerStore {
	/** Internal synchronous authority from the actual held ALS context; required for effectful callers. */
	assertAllocationLock?: (scope: ExecutionLedgerScope) => void;
	issuer: (
		organizationId: string,
		projectId: string,
		issuerId: string,
	) => Promise<TrustedExecutionIssuer | null>;
	withAllocationLock: <T>(
		scope: ExecutionLedgerScope,
		run: () => Promise<T>,
	) => Promise<T>;
	allocation: (
		scope: ExecutionLedgerScope,
	) => Promise<ExecutionAllocationRecord | null>;
	attempt: (
		scope: ExecutionLedgerScope,
		attemptId: string,
	) => Promise<ExecutionAttemptRecord | null>;
	reserveInitial: (
		allocation: ExecutionAllocationRecord,
		attempt: ExecutionAttemptRecord,
		sandbox: { image: string; volumeName: string },
	) => Promise<void>;
	reserveNext: (
		scope: ExecutionLedgerScope,
		expectedCasRevision: number,
		attempt: ExecutionAttemptRecord,
		sandbox: { image: string; volumeName: string },
		assertAdmissionFresh?: () => void,
	) => Promise<void>;
	updateAttempt: (
		scope: ExecutionLedgerScope,
		expectedCasRevision: number,
		attempt: ExecutionAttemptRecord,
		/** Synchronous internal admission fence, rechecked around awaited transactional work. */
		assertAdmissionFresh?: () => void,
	) => Promise<void>;
}
/** Immutable original allocation scope; a fresh Source proof cannot substitute these pins. */
export function executionAttemptMatchesAllocation(
	allocation: ExecutionAllocationRecord,
	attempt: ExecutionAttemptRecord,
): boolean {
	const source = attempt.binding.source;
	const original = allocation.binding.initial;
	return (
		attempt.allocationId === allocation.id &&
		attempt.organizationId === allocation.organizationId &&
		attempt.projectId === allocation.projectId &&
		source.organizationId === allocation.organizationId &&
		source.projectId === allocation.projectId &&
		source.allocationId === allocation.id &&
		source.allocationIssuerId === allocation.issuerId &&
		source.trustedBackendOwnerId === allocation.trustedBackendOwnerId &&
		source.backendPrincipalId === original.backendPrincipalId &&
		source.taskOwnerId === allocation.taskOwnerId &&
		source.tenantId === allocation.tenantId &&
		source.taskId === allocation.taskId &&
		source.repositoryAuthorizationId === original.repositoryAuthorizationId &&
		source.conversationId === original.conversationId &&
		source.parentContentHash === allocation.parentContentHash &&
		source.parentContentRevision === allocation.parentContentRevision &&
		source.executionExpiresAt === allocation.originalExecutionExpiresAt
	);
}
export const executionControllerRecipeSchema = z
	.object({
		provider: z.literal("boat"),
		providerOrg: id,
		template: id,
		snapshotId: id,
		machineType: id,
		platformControllerSha256: hash,
		policyPublicationHash: hash,
		configurationPolicyRevision: revision,
	})
	.strict();
export const executionCreationContextSchema = z
	.object({
		schemaVersion: z.literal(2),
		requestHash: hash,
		recipe: executionControllerRecipeSchema,
		absoluteExpiresAt: time,
		requestedAt: time,
		ttlSeconds: z.number().int().min(1).max(86400),
	})
	.strict()
	.refine(
		(value) =>
			value.requestedAt < value.absoluteExpiresAt &&
			value.requestedAt + value.ttlSeconds * 1000 <= value.absoluteExpiresAt,
		{ message: "Provider create TTL exceeds the immutable deadline" },
	);
export function assertExecutionWorkspaceRecoveryBinding(
	attempt: ExecutionAttemptRecord,
): void {
	if (!("backupBindingHash" in attempt.binding.source)) {
		return;
	}
	if (!attempt.journal.recoveryAdmissionV3) {
		throw new ExecutionAuthorityError("EXECUTION_WORKSPACE_BINDING_REQUIRED");
	}
	verifyWorkspaceRecoveryAdmissionSubject(
		attempt.journal.recoveryAdmissionV3,
		attempt.binding.source,
	);
}

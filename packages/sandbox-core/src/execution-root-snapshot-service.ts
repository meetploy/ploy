import { createPrivateKey, sign } from "node:crypto";

import {
	ExecutionAuthorityError,
	executionCanonicalHash,
	executionSignedBytes,
	parseExecutionJson,
} from "./execution-authority.js";
import {
	executionAllocationRecordSchema,
	executionAttemptRecordSchema,
	trustedExecutionIssuerSchema,
	assertExecutionWorkspaceRecoveryBinding,
} from "./execution-ledger.js";
import { ExecutionProofClient } from "./execution-proof-client.js";
import {
	executionRootSnapshotRequestSchema,
	executionRootSnapshotSchema,
	verifyExecutionRootSnapshot,
	EXECUTION_ROOT_AUTHORIZATION_BUDGET_MS,
} from "./execution-root-authorization.js";
import { rootTransportHoldsAllocation } from "./execution-root-custody.js";

import type {
	ExecutionLedgerStore,
	ExecutionStageName,
	TrustedExecutionIssuer,
} from "./execution-ledger.js";
import type { ExecutionProofVerificationContext } from "./execution-proof-auth.js";
import type { ExecutionProofClientOptions } from "./execution-proof-client.js";
import type { ExecutionRootSnapshot } from "./execution-root-authorization.js";

interface SnapshotSigner {
	issuerId: string;
	keyId: string;
	keyRevision: number;
	registryRevision: number;
	privateKey: string;
}
export interface ExecutionRootSnapshotServiceOptions {
	store: ExecutionLedgerStore;
	/** Platform-owned secret resolution only, never Root/worker env or request JSON. */
	loadSigners: (issuer: TrustedExecutionIssuer) => Promise<{
		request: ExecutionProofClientOptions["requestSigner"];
		snapshot: SnapshotSigner;
	} | null>;
	transport?: typeof fetch;
	clock?: () => number;
}
function unavailable(): never {
	throw new ExecutionAuthorityError("EXECUTION_ROOT_SNAPSHOT_UNAVAILABLE");
}
function context(
	issuer: TrustedExecutionIssuer,
): ExecutionProofVerificationContext {
	if (issuer.status !== "active") {
		return unavailable();
	}
	return {
		backendDeploymentId: issuer.backendDeploymentId,
		organizationId: issuer.organizationId,
		projectId: issuer.projectId,
		trustedBackendOwnerId: issuer.trustedBackendOwnerId,
		backendPrincipalId: issuer.backendPrincipalId,
		allocationIssuerId: issuer.id,
		delegationHash: issuer.publicMetadata.delegationHash,
		keys: issuer.publicMetadata.keys,
	};
}

/** Internal READONLY implementation; no HTTP route, enrollment, allocation, wake or mutation. */
export async function issueExecutionRootSnapshot(
	raw: unknown,
	options: ExecutionRootSnapshotServiceOptions,
): Promise<ExecutionRootSnapshot> {
	const started = performance.now();
	const now = options.clock ?? Date.now;
	const request = executionRootSnapshotRequestSchema.parse(
		typeof raw === "string" ? parseExecutionJson(raw) : raw,
	);
	let claimExpiresAt = request.expiresAt;
	const scope = {
		organizationId: request.pin.subject.organizationId,
		projectId: request.pin.subject.projectId,
		allocationId: request.pin.subject.allocationId,
	};
	const checkTime = () => {
		const wall = now();
		if (
			!Number.isSafeInteger(wall) ||
			wall < request.issuedAt ||
			wall >= claimExpiresAt ||
			performance.now() - started >= EXECUTION_ROOT_AUTHORIZATION_BUDGET_MS
		) {
			return unavailable();
		}
	};
	const readIssuer = async () => {
		const rawIssuer = await options.store.issuer(
			scope.organizationId,
			scope.projectId,
			request.pin.issuerId,
		);
		checkTime();
		if (!rawIssuer) {
			return unavailable();
		}
		const issuer = trustedExecutionIssuerSchema.parse(rawIssuer);
		if (
			issuer.status !== "active" ||
			issuer.id !== request.pin.subject.allocationIssuerId ||
			issuer.issuerRevision !== request.pin.issuerRevision ||
			issuer.keyRevision !== request.pin.keyRevision ||
			issuer.issuerRevision !== request.pin.revocationRevision
		) {
			return unavailable();
		}
		return issuer;
	};
	checkTime();
	return await options.store.withAllocationLock(scope, async () => {
		const readState = async () => {
			checkTime();
			const rawAllocation = await options.store.allocation(scope);
			const rawAttempt = await options.store.attempt(
				scope,
				request.pin.subject.attemptId,
			);
			checkTime();
			if (!rawAllocation || !rawAttempt) {
				return unavailable();
			}
			const allocation = executionAllocationRecordSchema.parse(rawAllocation);
			const attempt = executionAttemptRecordSchema.parse(rawAttempt);
			assertExecutionWorkspaceRecoveryBinding(attempt);
			const subject = request.pin.subject;
			const source = attempt.binding.source;
			const registration = subject.controllerReadyEvidence;
			const install = attempt.journal.slots["controller-install"];
			const stages: Record<
				typeof subject.executionAction,
				{ prior: ExecutionStageName; own?: ExecutionStageName; status: string }
			> = {
				"bootstrap-pinned": {
					prior: "controller-install",
					own: "application-bootstrap",
					status: "controller-ready",
				},
				"transfer-chunk": { prior: "manifest", status: "restoring" },
				restore: { prior: "manifest", own: "restore", status: "restoring" },
				"install-current-auth": {
					prior: "restore",
					own: "auth",
					status: "restoring",
				},
				"start-restored": {
					prior: "auth",
					own: "start",
					status: "auth-installed",
				},
			};
			const stage = stages[subject.executionAction];
			const prior = attempt.journal.slots[stage.prior];
			const own = stage.own ? attempt.journal.slots[stage.own] : undefined;
			// This is an effect permit, never a preflight. Chunk controls have no committed
			// per-operation binding here yet, so they deliberately remain unavailable.
			if (
				!stage.own ||
				!own ||
				own.state !== "intent" ||
				own.requestHash !== request.controlRequestHash
			) {
				return unavailable();
			}
			const pending = Object.entries(attempt.journal.slots).filter(
				([, slot]) => slot?.state === "intent" || slot?.state === "unknown",
			);
			if (
				allocation.id !== scope.allocationId ||
				allocation.organizationId !== scope.organizationId ||
				allocation.projectId !== scope.projectId ||
				allocation.issuerId !== request.pin.issuerId ||
				allocation.currentAttemptId !== attempt.id ||
				subject.taskOwnerId !== allocation.taskOwnerId ||
				subject.tenantId !== allocation.tenantId ||
				subject.taskId !== allocation.taskId ||
				subject.trustedBackendOwnerId !== allocation.trustedBackendOwnerId ||
				subject.backendPrincipalId !==
					allocation.binding.initial.backendPrincipalId ||
				subject.repositoryAuthorizationId !==
					allocation.binding.initial.repositoryAuthorizationId ||
				subject.conversationId !== allocation.binding.initial.conversationId ||
				allocation.casRevision !== request.pin.allocationCasRevision ||
				allocation.status === "closed" ||
				(allocation.status === "held" &&
					!(
						own?.state === "intent" &&
						own.requestHash === request.controlRequestHash
					)) ||
				allocation.originalExecutionExpiresAt !== subject.executionExpiresAt ||
				allocation.originalExecutionExpiresAt <= now() ||
				attempt.status !== stage.status ||
				attempt.casRevision !== request.pin.attemptCasRevision ||
				!attempt.active ||
				!attempt.providerHandle ||
				rootTransportHoldsAllocation(attempt.journal.rootTransport) ||
				(attempt.journal.controlClaims ?? []).some(
					(claim) =>
						claim.state === "unknown" ||
						(claim.state === "intent" &&
							(claim.claimedAt > now() ||
								claim.authorityExpiresAt <= now() ||
								claim.requestHash !== request.controlRequestHash ||
								claim.action !== subject.executionAction)),
				) ||
				(own !== undefined && own.state !== "intent") ||
				pending.some(
					([name, slot]) =>
						name !== stage.own ||
						slot?.state !== "intent" ||
						slot.requestHash !== request.controlRequestHash,
				) ||
				!install ||
				install.state !== "committed" ||
				!install.receiptId ||
				!install.completedAt ||
				install.completedAt > now() ||
				install.receiptId !== subject.controllerRegistrationId ||
				install.evidenceHash !==
					executionCanonicalHash("controller-ready-evidence", registration) ||
				registration.registrationRevision !==
					request.pin.controllerRegistrationRevision ||
				registration.platformControllerSha256 !==
					attempt.binding.platformControllerSha256 ||
				!prior ||
				prior.state !== "committed" ||
				prior.receiptId !== subject.expectedStageReceiptId ||
				subject.physicalSandboxId !== attempt.physicalSandboxId ||
				subject.assignedScopeHash !== attempt.assignedScopeHash ||
				subject.parentContentHash !== allocation.parentContentHash ||
				subject.parentContentRevision !== allocation.parentContentRevision ||
				Object.entries(source).some(
					([field, value]) =>
						field in subject &&
						subject[field as keyof typeof subject] !== value,
				)
			) {
				return unavailable();
			}
			for (const claim of attempt.journal.controlClaims ?? []) {
				if (claim.state === "intent") {
					claimExpiresAt = Math.min(claimExpiresAt, claim.authorityExpiresAt);
				}
			}
			checkTime();
			return { allocation, attempt };
		};
		const issuer = await readIssuer();
		await readState();
		const signers = await options.loadSigners(issuer);
		checkTime();
		if (!signers) {
			return unavailable();
		}
		const client = new ExecutionProofClient({
			origin: issuer.publicMetadata.backendOrigin,
			readCurrentTrust: async () => context(await readIssuer()),
			requestSigner: signers.request,
			transport: options.transport,
			clock: now,
		});
		const proof = await client.request(
			"current-authorization",
			request.pin.subject,
			request.nonce,
		);
		checkTime();
		if (
			proof.action !== "current-authorization" ||
			proof.proof.ownerRevision !== request.pin.ownerRevision ||
			proof.proof.repositoryAuthorizationRevision !==
				request.pin.repositoryAuthorizationRevision ||
			proof.proof.configurationPolicyRevision !==
				request.pin.configurationPolicyRevision ||
			proof.proof.policyPublicationHash !== request.pin.policyPublicationHash
		) {
			return unavailable();
		}
		const current = await readIssuer();
		await readState();
		const signer = signers.snapshot;
		const keys = current.publicMetadata.keys.filter(
			(key) =>
				key.status === "active" &&
				key.role === "controller-evidence" &&
				key.issuerId === signer.issuerId &&
				key.keyId === signer.keyId &&
				key.keyRevision === signer.keyRevision &&
				key.registryRevision === signer.registryRevision,
		);
		if (keys.length !== 1 || signer.privateKey.length > 4096) {
			return unavailable();
		}
		const privateKey = createPrivateKey(signer.privateKey);
		if (privateKey.asymmetricKeyType !== "ed25519") {
			return unavailable();
		}
		const body = {
			version: 2,
			authorityClass: "platform-execution-snapshot",
			platformIssuerId: signer.issuerId,
			keyId: signer.keyId,
			keyRevision: signer.keyRevision,
			registryRevision: signer.registryRevision,
			backendDeploymentId: current.backendDeploymentId,
			purpose: "execution-recovery",
			audience: "ploy:execution-control:v1",
			request,
			current: true,
			credentialCurrent: true,
			upstreamAuthorizationProofHash: executionCanonicalHash(
				"upstream-authorization-proof",
				proof,
			),
			issuedAt: now(),
			expiresAt: Math.min(request.expiresAt, proof.expiresAt, claimExpiresAt),
		};
		const snapshot = executionRootSnapshotSchema.parse({
			...body,
			signature: sign(null, executionSignedBytes(body), privateKey).toString(
				"base64url",
			),
		});
		checkTime();
		return verifyExecutionRootSnapshot(snapshot, request, keys[0], now());
	});
}

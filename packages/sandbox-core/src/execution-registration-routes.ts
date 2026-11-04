import { randomUUID } from "node:crypto";

import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";

import { deriveInitialExecutionAdmission } from "./execution-admission.js";
import {
	ExecutionAuthorityError,
	executionCanonicalHash,
	parseExecutionJson,
} from "./execution-authority.js";
import {
	executionAllocationRecordSchema,
	executionAttemptRecordSchema,
	PRIVATE_EXECUTION_SANDBOX_PREFIX,
	trustedExecutionIssuerSchema,
} from "./execution-ledger.js";
import { ExecutionProofClient } from "./execution-proof-client.js";
import {
	signExecutionRegistrationReceipt,
	verifyExecutionRegistrationRequest,
	verifyExecutionRegistrationReceipt,
} from "./execution-registration.js";

import type {
	ExecutionLedgerStore,
	TrustedExecutionIssuer,
} from "./execution-ledger.js";
import type { ExecutionProofVerificationContext } from "./execution-proof-auth.js";
import type { ExecutionRegistrationRequest } from "./execution-registration.js";

export interface ExecutionRegistrationPlatformSigner {
	issuerId: string;
	keyId: string;
	keyRevision: number;
	registryRevision: number;
	privateKey: string;
}
export interface ExecutionRegistrationPlan {
	/** CURRENT platform policy/artifact pin, not caller input and not evidence of controller installation. */
	provider: string;
	image: string;
	platformControllerSha256: string;
}
export interface ExecutionRegistrationRouteOptions {
	store: ExecutionLedgerStore;
	/** Global identifier lookup derives org/project only from enrolled trusted platform storage. */
	findIssuer: (issuerId: string) => Promise<TrustedExecutionIssuer | null>;
	loadPlatformSigner: (
		issuer: TrustedExecutionIssuer,
	) => Promise<ExecutionRegistrationPlatformSigner | null>;
	loadRegistrationPlan: (
		issuer: TrustedExecutionIssuer,
	) => Promise<ExecutionRegistrationPlan | null>;
	transport?: typeof fetch;
	clock?: () => number;
}
function unavailable(): never {
	throw new ExecutionAuthorityError("EXECUTION_REGISTRATION_UNAVAILABLE");
}
function trustContext(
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

/** Metadata registration only. No create/resume/exec, credentials, Root availability or provider side effects. */
export function createExecutionRegistrationRoutes(
	options: ExecutionRegistrationRouteOptions,
): Hono {
	const routes = new Hono();
	const now = options.clock ?? Date.now;
	routes.use(
		"*",
		bodyLimit({
			maxSize: 65536,
			onError: (context) =>
				context.json({ code: "EXECUTION_REGISTRATION_INVALID" }, 413),
		}),
	);
	async function handle(
		raw: string,
		issuerId: string,
		expectedAction: ExecutionRegistrationRequest["action"],
	) {
		const started = performance.now();
		const checkDeadline = () => {
			if (performance.now() - started >= 30000) {
				return unavailable();
			}
		};
		const issuerRow = await options.findIssuer(issuerId);
		checkDeadline();
		if (!issuerRow) {
			return unavailable();
		}
		const issuer = trustedExecutionIssuerSchema.parse(issuerRow);
		const request = verifyExecutionRegistrationRequest(
			parseExecutionJson(raw),
			issuer,
			now(),
		);
		if (request.issuerId !== issuerId || request.action !== expectedAction) {
			return unavailable();
		}
		const initial = deriveInitialExecutionAdmission(request.descriptor);
		const scope = {
			organizationId: issuer.organizationId,
			projectId: issuer.projectId,
			allocationId: initial.allocationId,
		};
		const signer = await options.loadPlatformSigner(issuer);
		checkDeadline();
		if (!signer) {
			return unavailable();
		}
		return await options.store.withAllocationLock(scope, async () => {
			checkDeadline();
			const fresh = await options.findIssuer(issuer.id);
			if (!fresh) {
				return unavailable();
			}
			verifyExecutionRegistrationRequest(request, fresh, now());
			let allocation = await options.store.allocation(scope);
			if (
				allocation &&
				(executionCanonicalHash(
					"initial-source-subject",
					allocation.binding.initial,
				) !==
					executionCanonicalHash("initial-source-subject", initial.subject) ||
					allocation.logicalSandboxId !==
						request.descriptor.actor.logicalSandboxId)
			) {
				return unavailable();
			}
			if (!allocation) {
				if (expectedAction !== "register-initial") {
					return unavailable();
				}
				const plan = await options.loadRegistrationPlan(fresh);
				if (
					!plan ||
					!/^[a-f0-9]{64}$/.test(plan.platformControllerSha256) ||
					!plan.provider ||
					!plan.image
				) {
					return unavailable();
				}
				const proofClient = new ExecutionProofClient({
					origin: fresh.publicMetadata.backendOrigin,
					readCurrentTrust: async () => {
						const current = await options.findIssuer(issuer.id);
						if (!current) {
							return unavailable();
						}
						return trustContext(current);
					},
					requestSigner: signer,
					transport: options.transport,
					clock: now,
				});
				// This actual signed READONLY source call cannot manufacture or promote a FIRST descriptor.
				await proofClient.request("initial-admission", initial.subject);
				checkDeadline();
				const current = await options.findIssuer(issuer.id);
				if (!current) {
					return unavailable();
				}
				verifyExecutionRegistrationRequest(request, current, now());
				const physical = PRIVATE_EXECUTION_SANDBOX_PREFIX + randomUUID();
				allocation = executionAllocationRecordSchema.parse({
					id: initial.allocationId,
					issuerId: current.id,
					organizationId: current.organizationId,
					projectId: current.projectId,
					trustedBackendOwnerId: current.trustedBackendOwnerId,
					taskOwnerId: initial.subject.taskOwnerId,
					tenantId: initial.subject.tenantId,
					taskId: initial.subject.taskId,
					logicalSandboxId: request.descriptor.actor.logicalSandboxId,
					issuerRevisionAtAdmission: current.issuerRevision,
					issuerKeyRevisionAtAdmission: current.keyRevision,
					parentContentHash: initial.parentContentHash,
					parentContentRevision: initial.subject.parentContentRevision,
					binding: {
						schemaVersion: 2,
						initial: initial.subject,
						logicalSandboxId: request.descriptor.actor.logicalSandboxId,
						issuerRevisionAtAdmission: current.issuerRevision,
						issuerKeyRevisionAtAdmission: current.keyRevision,
					},
					originalExecutionExpiresAt: initial.subject.executionExpiresAt,
					currentAttemptId: initial.subject.attemptId,
					casRevision: 1,
					status: "open",
				});
				const first = executionAttemptRecordSchema.parse({
					id: initial.subject.attemptId,
					allocationId: allocation.id,
					organizationId: current.organizationId,
					projectId: current.projectId,
					sandboxId: randomUUID(),
					physicalSandboxId: physical,
					epoch: 1,
					bootId: initial.subject.bootId,
					assignedScopeHash: executionCanonicalHash(
						"assigned-execution-scope",
						{
							initial: initial.subject,
							physical,
							platformControllerSha256: plan.platformControllerSha256,
						},
					),
					requestHash: executionCanonicalHash(
						"initial-registration-content",
						request.descriptor,
					),
					idempotencyKey: initial.receipts.originalAdmissionReceiptId,
					provider: plan.provider,
					providerHandle: null,
					active: true,
					casRevision: 1,
					status: "reserved",
					binding: {
						schemaVersion: 2,
						source: initial.subject,
						physicalSandboxId: physical,
						assignedScopeHash: executionCanonicalHash(
							"assigned-execution-scope",
							{
								initial: initial.subject,
								physical,
								platformControllerSha256: plan.platformControllerSha256,
							},
						),
						platformControllerSha256: plan.platformControllerSha256,
					},
					journal: { schemaVersion: 2, slots: {}, chunks: [] },
				});
				checkDeadline();
				await options.store.reserveInitial(allocation, first, {
					image: plan.image,
					volumeName: `execution-${first.sandboxId}`,
				});
			}
			const first = await options.store.attempt(
				scope,
				initial.subject.attemptId,
			);
			if (!first) {
				return unavailable();
			}
			const current = await options.findIssuer(issuer.id);
			if (!current) {
				return unavailable();
			}
			verifyExecutionRegistrationRequest(request, current, now());
			const currentSigner = await options.loadPlatformSigner(current);
			if (!currentSigner) {
				return unavailable();
			}
			checkDeadline();
			const issuedAt = now();
			const receipt = signExecutionRegistrationReceipt(
				{
					version: 2,
					authorityClass: "platform-execution-receipt",
					purpose: "execution-recovery",
					action: request.action,
					audience: `backend-execution:${current.backendDeploymentId}:v2`,
					platformIssuerId: currentSigner.issuerId,
					keyId: currentSigner.keyId,
					keyRevision: currentSigner.keyRevision,
					registryRevision: currentSigner.registryRevision,
					nonce: request.nonce,
					requestHash: request.requestHash,
					issuedAt,
					expiresAt: Math.min(issuedAt + 30000, request.expiresAt),
					registration: {
						registrationId: initial.receipts.originalAdmissionReceiptId,
						allocationId: initial.allocationId,
						attemptId: first.id,
						epoch: first.epoch,
						bootId: first.bootId,
						parentContentHash: allocation.parentContentHash,
						reservationIntentHash: initial.reservationIntentHash,
						originalExecutionExpiresAt: allocation.originalExecutionExpiresAt,
						state:
							allocation.status === "closed"
								? "closed"
								: first.status === "reserved"
									? "reserved"
									: "unknown",
					},
				},
				currentSigner.privateKey,
			);
			verifyExecutionRegistrationReceipt(receipt, request, current, now());
			return receipt;
		});
	}
	for (const [path, action] of [
		["initial", "register-initial"],
		["initial-metadata", "initial-metadata"],
	] as const) {
		routes.post(`/:issuerId/${path}`, async (context) => {
			context.header("Cache-Control", "no-store");
			return context.json(
				await handle(
					await context.req.text(),
					context.req.param("issuerId") ?? "",
					action,
				),
			);
		});
	}
	routes.onError((error, context) =>
		context.json(
			{
				code:
					error instanceof ExecutionAuthorityError
						? error.code
						: "EXECUTION_REGISTRATION_INVALID",
			},
			error instanceof ExecutionAuthorityError &&
				error.code === "EXECUTION_REGISTRATION_UNAVAILABLE"
				? 503
				: 401,
		),
	);
	return routes;
}

import { generateKeyPairSync, randomUUID } from "node:crypto";

import { expect, vi } from "vitest";

import { EXECUTION_CONTROLLER_HELPER_SHA256 } from "@/execution-controller-install.js";
import { PrivateExecutionControllerService } from "@/execution-controller-service.js";
import { executionLedgerStore as persistedStore } from "@/execution-ledger-store.js";

import { db, pool, tables } from "@meetploy/db";
import {
	executionAllocationRecordSchema,
	executionAttemptRecordSchema,
	executionProofSubjectHash,
	initialAdmissionSubjectSchema,
	signExecutionProofResponse,
	trustedExecutionIssuerSchema,
	verifyPlatformExecutionProofRequest,
} from "@meetploy/sandbox-core";

import { certifiedOwnerPgFixture } from "./execution-certified-owner-pg.fixture.js";

import type {
	ExecutionAttemptRecord,
	ExecutionLedgerStore,
} from "@meetploy/sandbox-core";

export function fixture(
	platformControllerSha256: string = EXECUTION_CONTROLLER_HELPER_SHA256,
) {
	const hash = "a".repeat(64);
	const keyPairs = (
		["platform-request", "controller-evidence", "backend-response"] as const
	).map((role) => {
		const pair = generateKeyPairSync("ed25519");
		return {
			privateKey: pair.privateKey
				.export({ type: "pkcs8", format: "pem" })
				.toString(),
			record: {
				issuerId: role === "backend-response" ? "source" : "platform",
				issuerRevision: 1,
				keyId: role,
				keyRevision: 1,
				registryRevision: 1,
				role,
				publicKey: pair.publicKey
					.export({ type: "spki", format: "pem" })
					.toString(),
				backendDeploymentId: "deployment",
				organizationId: "organization",
				projectId: "project",
				delegationHash: hash,
				status: "active" as const,
			},
		};
	});
	const [requestKey, evidenceKey, sourceKey] = keyPairs;
	const signer = (key: typeof requestKey) => ({
		issuerId: key.record.issuerId,
		keyId: key.record.keyId,
		keyRevision: 1,
		registryRevision: 1,
		privateKey: key.privateKey,
	});
	const issuer = trustedExecutionIssuerSchema.parse({
		id: "source",
		organizationId: "organization",
		projectId: "project",
		trustedBackendOwnerId: "operator",
		backendPrincipalId: "backend",
		backendDeploymentId: "deployment",
		issuerRevision: 1,
		keyRevision: 1,
		publicKey: sourceKey.record.publicKey,
		certifiedResourceOwnerScopeHash: hash,
		status: "active",
		publicMetadata: {
			schemaVersion: 2,
			backendOrigin: "https://owned-source.invalid",
			delegationHash: hash,
			keys: keyPairs.map((key) => key.record),
			requestKeyId: "platform-request",
			requestPrivateKeyRef: "server-only",
		},
	});
	const source = initialAdmissionSubjectSchema.parse({
		organizationId: "organization",
		projectId: "project",
		trustedBackendOwnerId: "operator",
		backendPrincipalId: "backend",
		allocationIssuerId: "source",
		allocationId: "allocation",
		tenantId: "tenant",
		taskOwnerId: "owner",
		repositoryAuthorizationId: "repository",
		taskId: "task",
		conversationId: "conversation",
		attemptId: "attempt",
		epoch: 1,
		bootId: "runner-boot",
		reservationIntentHash: hash,
		parentContentHash: hash,
		parentContentRevision: 1,
		executionExpiresAt: Date.now() + 300000,
		contentHash: hash,
		applicationRuntimeSha256: hash,
		reservationId: "reservation",
		originalAdmissionReceiptId: "first",
		originalDeadlineReceiptId: "deadline",
		originalFundingReceiptId: "funding",
	});
	const allocation = executionAllocationRecordSchema.parse({
		id: "allocation",
		issuerId: "source",
		organizationId: "organization",
		projectId: "project",
		trustedBackendOwnerId: "operator",
		taskOwnerId: "owner",
		tenantId: "tenant",
		taskId: "task",
		logicalSandboxId: "logical",
		issuerRevisionAtAdmission: 1,
		issuerKeyRevisionAtAdmission: 1,
		parentContentHash: hash,
		parentContentRevision: 1,
		binding: {
			schemaVersion: 2,
			initial: source,
			logicalSandboxId: "logical",
			issuerRevisionAtAdmission: 1,
			issuerKeyRevisionAtAdmission: 1,
		},
		originalExecutionExpiresAt: source.executionExpiresAt,
		currentAttemptId: "attempt",
		casRevision: 1,
		status: "open",
	});
	let attempt = executionAttemptRecordSchema.parse({
		id: "attempt",
		allocationId: "allocation",
		organizationId: "organization",
		projectId: "project",
		sandboxId: "sandbox-row",
		physicalSandboxId: "_ploy:private-execution:v2:physical",
		epoch: 1,
		bootId: "runner-boot",
		assignedScopeHash: hash,
		requestHash: hash,
		idempotencyKey: "first",
		provider: "boat",
		providerHandle: "recorded-handle",
		active: true,
		casRevision: 2,
		status: "allocating",
		binding: {
			schemaVersion: 2,
			source,
			physicalSandboxId: "_ploy:private-execution:v2:physical",
			assignedScopeHash: hash,
			platformControllerSha256,
		},
		journal: {
			schemaVersion: 2,
			chunks: [],
			slots: {
				create: {
					requestHash: hash,
					idempotencyKey: "create",
					state: "committed",
					receiptId: "provider-created",
					completedAt: Date.now(),
				},
			},
		},
	});
	const scope = {
		organizationId: "organization",
		projectId: "project",
		allocationId: "allocation",
	};
	let lost = false;
	let active = false;
	let funded = true;
	let tail = Promise.resolve();
	let lostCommitAck = false;
	let rejectReadyCommit = false;
	let onSource: () => void = () => undefined;
	let onWrite: () => void = () => undefined;
	let onExec: () => void = () => undefined;
	const check = () => {
		if (!active || lost) {
			throw new Error("lost actual lock authority");
		}
	};
	const store: ExecutionLedgerStore = {
		assertAllocationLock: (current) => {
			check();
			if (
				current.organizationId !== scope.organizationId ||
				current.projectId !== scope.projectId ||
				current.allocationId !== scope.allocationId
			) {
				throw new Error("wrong held scope");
			}
		},
		withAllocationLock: async (_scope, run) => {
			const prior = tail;
			let release: (() => void) | undefined;
			tail = new Promise<void>((resolve) => {
				release = resolve;
			});
			await prior;
			active = true;
			try {
				return await run();
			} finally {
				active = false;
				release!();
			}
		},
		issuer: vi.fn(async () => {
			check();
			return structuredClone(issuer);
		}),
		allocation: vi.fn(async () => {
			check();
			return structuredClone(allocation);
		}),
		attempt: vi.fn(async () => {
			check();
			return structuredClone(attempt);
		}),
		reserveInitial: vi.fn(async () => {
			throw new Error("unexpected create");
		}),
		reserveNext: vi.fn(async () => {
			throw new Error("unexpected create");
		}),
		updateAttempt: vi.fn(async (_scope, cas, next) => {
			check();
			if (attempt.casRevision !== cas) {
				throw new Error("stale CAS");
			}
			if (rejectReadyCommit && next.status === "controller-ready") {
				throw new Error("evidence CAS rejected");
			}
			attempt = executionAttemptRecordSchema.parse(structuredClone(next));
			if (allocation.status !== "closed") {
				allocation.status =
					attempt.status === "erased"
						? "open"
						: attempt.status === "unknown" ||
							  attempt.status === "failed" ||
							  (attempt.journal.controlClaims ?? []).some(
									(claim) =>
										claim.state === "intent" || claim.state === "unknown",
							  ) ||
							  Object.values(attempt.journal.slots).some(
									(slot) =>
										slot?.state === "unknown" || slot?.state === "intent",
							  )
							? "held"
							: "open";
			}
			if (
				lostCommitAck &&
				next.journal.slots["controller-install"]?.state === "committed"
			) {
				throw new Error("lost commit ACK");
			}
		}),
	};
	const files = new Map<string, string>();
	const runtime = {
		name: "boat" as const,
		inspectState: vi.fn(
			async (_handle: string): Promise<"running" | "unknown"> => "running",
		),
		writeFile: vi.fn(async (_handle: string, path: string, content: string) => {
			files.set(path, content);
			onWrite();
		}),
		exec: vi.fn(
			async (
				_handle: string,
				_command: string,
				_options?: { timeoutMs?: number },
			) => {
				onExec();
				const [, input] = [...files.entries()].find(([path]) =>
					path.endsWith(".controller.json"),
				)!;
				const request = JSON.parse(input) as Record<string, unknown>;
				return {
					exitCode: 0,
					stderr: "",
					stdout: JSON.stringify({
						...request,
						challengeIssuedAt: undefined,
						state: "controller-ready",
						rootBootId: randomUUID(),
						controllerInstanceId: randomUUID(),
						pid: 123,
						processStart: "1234",
						observedAt: Date.now(),
						noAgent: true,
						runtimeCapabilities: {
							bootstrapPinned: false,
							executionControl: false,
							snapshot: false,
							restore: false,
							hostedRecovery: false,
						},
					}),
				};
			},
		),
	};
	const requests: string[] = [];
	const transport = vi.fn<typeof fetch>(async (_url, init) => {
		const context = {
			backendDeploymentId: issuer.backendDeploymentId,
			organizationId: issuer.organizationId,
			projectId: issuer.projectId,
			trustedBackendOwnerId: issuer.trustedBackendOwnerId,
			backendPrincipalId: issuer.backendPrincipalId,
			allocationIssuerId: issuer.id,
			delegationHash: issuer.publicMetadata.delegationHash,
			keys: issuer.publicMetadata.keys,
		};
		const request = verifyPlatformExecutionProofRequest(
			JSON.parse(String(init?.body)),
			context,
			Date.now(),
		);
		if (request.action !== "initial-admission" || !funded) {
			throw new Error("SOURCE_AUTHORIZATION_INVALID");
		}
		requests.push(request.nonce);
		onSource();
		const now = Date.now();
		return Response.json(
			signExecutionProofResponse(
				{
					version: 2,
					authorityClass: "backend-proof-response",
					issuerId: issuer.id,
					issuerRevision: 1,
					keyId: "backend-response",
					keyRevision: 1,
					registryRevision: 1,
					backendDeploymentId: "deployment",
					purpose: "execution-recovery",
					audience: request.audience,
					nonce: request.nonce,
					requestHash: request.requestHash,
					subjectHash: executionProofSubjectHash(request),
					issuedAt: now,
					expiresAt: request.expiresAt,
					action: "initial-admission",
					subject: request.subject,
					proof: {
						current: true,
						ownerRevision: 1,
						repositoryAuthorizationRevision: 1,
						credentialAuthorizationRevision: 1,
						configurationPolicyRevision: 1,
						reservationId: source.reservationId,
						admissionReceiptId: source.originalAdmissionReceiptId,
						originalExecutionExpiresAt: source.executionExpiresAt,
						parentContentHash: source.parentContentHash,
						parentContentRevision: source.parentContentRevision,
						applicationRuntimeSha256: source.applicationRuntimeSha256,
						credentialBindingHash: hash,
						policyPublicationHash: hash,
						funding: {
							kind: "initial",
							heldSandbox: true,
							heldTurn: false,
							dailyTurnDebit: 0,
							sandboxReservationId: source.reservationId,
							turnReservationId: null,
							policyReceiptId: source.originalFundingReceiptId,
						},
					},
				},
				sourceKey.privateKey,
			),
		);
	});
	const options = {
		store,
		runtime,
		transport,
		loadSigners: vi.fn(async () => ({
			request: signer(requestKey),
			evidence: signer(evidenceKey),
		})),
	};
	const service = new PrivateExecutionControllerService(options);
	return {
		scope,
		allocation,
		issuer,
		options,
		service,
		runtime,
		files,
		requests,
		initial: source,
		attempt: () => attempt,
		setAttempt: (value: ExecutionAttemptRecord) => {
			attempt = value;
		},
		loseLock: () => {
			lost = true;
		},
		reconnect: () => {
			lost = false;
		},
		revokeFunding: () => {
			funded = false;
		},
		onSource: (callback: () => void) => {
			onSource = callback;
		},
		onWrite: (callback: () => void) => {
			onWrite = callback;
		},
		onExec: (callback: () => void) => {
			onExec = callback;
		},
		loseCommitAck: () => {
			lostCommitAck = true;
		},
		rejectReadyCommit: () => {
			rejectReadyCommit = true;
		},
		evidenceKey: evidenceKey.record.publicKey,
		secrets: [
			requestKey.privateKey,
			evidenceKey.privateKey,
			sourceKey.privateKey,
		],
	};
}

export async function ownedPgFixture(
	checkParentRevision: boolean = false,
	reservedOnly: boolean = false,
	platformControllerSha256: string = EXECUTION_CONTROLLER_HELPER_SHA256,
) {
	const url = new URL(process.env.DATABASE_URL ?? "");
	if (
		!["127.0.0.1", "localhost"].includes(url.hostname) ||
		!/^[/]ploytest(?:_[a-z0-9_]+)?$/.test(url.pathname) ||
		url.search ||
		url.hash
	) {
		throw new Error("Owned local fixture required");
	}
	const f = fixture(platformControllerSha256);
	const prefix = `controller-service-${randomUUID()}`;
	const organizationId = `${prefix}-org`,
		projectId = `${prefix}-project`,
		allocationId = `${prefix}-allocation`,
		attemptId = `${prefix}-attempt`,
		issuerId = `${prefix}-issuer`;
	Object.assign(f.scope, { organizationId, projectId, allocationId });
	Object.assign(f.issuer, { id: issuerId, organizationId, projectId });
	for (const key of f.issuer.publicMetadata.keys) {
		Object.assign(key, {
			organizationId,
			projectId,
			...(key.role === "backend-response" ? { issuerId } : {}),
		});
	}
	Object.assign(f.initial, {
		organizationId,
		projectId,
		allocationId,
		attemptId,
		allocationIssuerId: issuerId,
		taskId: `${prefix}-task`,
	});
	Object.assign(f.allocation, {
		id: allocationId,
		issuerId,
		organizationId,
		projectId,
		taskId: f.initial.taskId,
		currentAttemptId: attemptId,
		logicalSandboxId: `${prefix}-logical`,
	});
	f.allocation.binding.initial = structuredClone(f.initial);
	f.allocation.binding.logicalSandboxId = f.allocation.logicalSandboxId;
	const attempt = f.attempt();
	Object.assign(attempt, {
		id: attemptId,
		allocationId,
		organizationId,
		projectId,
		sandboxId: `${prefix}-sandbox`,
		physicalSandboxId: `_ploy:private-execution:v2:${prefix}`,
	});
	attempt.binding.source = structuredClone(f.initial);
	attempt.binding.physicalSandboxId = attempt.physicalSandboxId;
	const ownerFixture = certifiedOwnerPgFixture(f.scope, f.issuer, {
		platformControllerSha256,
		policyPublicationHash: "a".repeat(64),
		configurationPolicyRevision: 1,
	});
	const cleanup = async () => {
		await ownerFixture.cleanupRecipe();
		for (const table of [
			"execution_attempt",
			"execution_allocation",
			"trusted_backend_issuer",
			"sandbox",
			"project",
		]) {
			await pool.query(`DELETE FROM ${table} WHERE organization_id=$1`, [
				organizationId,
			]);
		}
		await ownerFixture.cleanup();
		await pool.query("DELETE FROM organization WHERE id=$1", [organizationId]);
	};
	try {
		await db.insert(tables.organization).values({
			id: organizationId,
			name: "Owned synthetic controller caller fixture",
		});
		await db.insert(tables.project).values({
			id: projectId,
			organizationId,
			name: "Controller caller",
			deploymentUrl: `${prefix}.example.test`,
		});
		const signers = await f.options.loadSigners();
		await ownerFixture.seed({
			[f.issuer.publicMetadata.requestPrivateKeyRef]:
				signers.request.privateKey,
			[`${signers.evidence.issuerId}:${signers.evidence.keyId}:${signers.evidence.keyRevision}`]:
				signers.evidence.privateKey,
		});
		await db.insert(tables.trustedBackendIssuer).values(f.issuer);
		const reserved = executionAttemptRecordSchema.parse({
			...attempt,
			status: "reserved",
			casRevision: 1,
			providerHandle: null,
			journal: { schemaVersion: 2, slots: {}, chunks: [] },
		});
		if (checkParentRevision) {
			const invalid = executionAttemptRecordSchema.parse({
				...reserved,
				binding: {
					...reserved.binding,
					source: {
						...reserved.binding.source,
						parentContentRevision:
							reserved.binding.source.parentContentRevision + 1,
					},
				},
			});
			await expect(
				persistedStore.withAllocationLock(f.scope, () =>
					persistedStore.reserveInitial(f.allocation, invalid, {
						image: "fixture",
						volumeName: "fixture",
					}),
				),
			).rejects.toThrow();
			expect(await persistedStore.allocation(f.scope)).toBeNull();
			expect(await persistedStore.attempt(f.scope, invalid.id)).toBeNull();
		}
		await persistedStore.withAllocationLock(f.scope, async () => {
			await persistedStore.reserveInitial(f.allocation, reserved, {
				image: "fixture",
				volumeName: "fixture",
			});
			if (!reservedOnly) {
				await persistedStore.updateAttempt(f.scope, 1, attempt);
			}
		});
		if (reservedOnly) {
			f.setAttempt(reserved);
		}
		const service = new PrivateExecutionControllerService({
			...f.options,
			store: persistedStore,
		});
		return {
			...f,
			service,
			cleanup,
			attemptId,
			organizationId,
			ownerFixture,
			resourceOwnerRecipe: ownerFixture.recipe,
			resourceOwnerApi: ownerFixture.providerApi,
		};
	} catch (error) {
		await cleanup();
		throw error;
	}
}

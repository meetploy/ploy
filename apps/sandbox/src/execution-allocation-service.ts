import { randomUUID } from "node:crypto";

import {
	ExecutionAuthorityError,
	ExecutionProofClient,
	executionAllocationRecordSchema,
	executionAttemptRecordSchema,
	executionAttemptMatchesAllocation,
	executionCanonicalHash,
	executionControllerRecipeSchema,
	executionCreationContextSchema,
	parseExecutionJson,
	remainingLeaseTtlSeconds,
	trustedExecutionIssuerSchema,
	assertExecutionWorkspaceRecoveryBinding,
} from "@meetploy/sandbox-core";
import { assertResourceOwnerCertificateIssuer } from "@meetploy/sandbox-core/resource-owner";

import { PROVISION_TIMEOUT_MS } from "./boat-runtime.js";
import { EXECUTION_CONTROLLER_HELPER_SHA256 } from "./execution-controller-install.js";
import {
	createPrivatePlatformExecutionControllerService,
	loadControllerSigners,
} from "./execution-controller-service.js";
import { executionGrowthLedgerStore } from "./execution-ledger-store.js";
import { assertNativeResourceOwnerGrowth } from "./execution-resource-owner-preflight.js";

import type { BoatRuntime } from "./boat-runtime.js";
import type { PrivateExecutionControllerServiceOptions } from "./execution-controller-service.js";
import type {
	ExecutionLedgerScope,
	ExecutionLedgerStore,
	ExecutionAttemptRecord,
	TrustedExecutionIssuer,
	ControllerReadyEvidence,
} from "@meetploy/sandbox-core";
import type { z } from "zod";

type Recipe = z.infer<typeof executionControllerRecipeSchema>;
export interface PrivateExecutionAllocationOptions {
	store: ExecutionLedgerStore;
	runtime: Pick<BoatRuntime, "name" | "launch" | "absoluteLeaseReceipt">;
	loadSigners: PrivateExecutionControllerServiceOptions["loadSigners"];
	/** Server-owned exact minimal recipe only. No request/project/default-template fallback. */
	loadRecipe: (issuer: TrustedExecutionIssuer) => Promise<Recipe | null>;
	transport?: typeof fetch;
	clock?: () => number;
}
export interface PrivateExecutionCreationReceipt {
	allocationId: string;
	attemptId: string;
	physicalSandboxId: string;
	providerHandle: string;
	receiptId: string;
	requestHash: string;
	originalExecutionExpiresAt: number;
	/** Relative provider TTL is not independently verified absolute expiry. */
	providerExpiryVerified: false;
}
function unknown(): never {
	throw new ExecutionAuthorityError("EXECUTION_CREATION_UNKNOWN");
}

/** One known private physical create or exact receipt read; unknown POSTs are NEVER retried. Unmounted. */
export class PrivateExecutionAllocationService {
	public constructor(
		private readonly options: PrivateExecutionAllocationOptions,
	) {}
	public async allocate(
		scope: ExecutionLedgerScope,
		attemptId: string,
	): Promise<PrivateExecutionCreationReceipt> {
		const { store, runtime } = this.options;
		const now = this.options.clock ?? Date.now;
		const lock = store.assertAllocationLock;
		if (!lock || runtime.name !== "boat") {
			return unknown();
		}
		const assertLock = () => {
			Reflect.apply(lock, store, [scope]);
		};
		const result = await store.withAllocationLock(scope, async () => {
			assertLock();
			const parentRow = await store.allocation(scope);
			assertLock();
			const first = await store.attempt(scope, attemptId);
			assertLock();
			if (!parentRow || !first) {
				return unknown();
			}
			const allocation = executionAllocationRecordSchema.parse(parentRow);
			let attempt = executionAttemptRecordSchema.parse(first);
			assertExecutionWorkspaceRecoveryBinding(attempt);
			if (
				!executionAttemptMatchesAllocation(allocation, attempt) ||
				allocation.currentAttemptId !== attemptId ||
				attempt.provider !== "boat" ||
				attempt.binding.platformControllerSha256 !==
					EXECUTION_CONTROLLER_HELPER_SHA256
			) {
				return unknown();
			}
			const immutable = executionCanonicalHash("private-create-record", {
				parent: allocation.binding,
				attempt: attempt.binding,
				provider: attempt.provider,
			});
			const readIssuer = async () => {
				const raw = await store.issuer(
					scope.organizationId,
					scope.projectId,
					allocation.issuerId,
				);
				assertLock();
				if (!raw) {
					return unknown();
				}
				const issuer = trustedExecutionIssuerSchema.parse(raw);
				if (
					issuer.status !== "active" ||
					issuer.id !== allocation.issuerId ||
					issuer.organizationId !== scope.organizationId ||
					issuer.projectId !== scope.projectId ||
					issuer.trustedBackendOwnerId !== allocation.trustedBackendOwnerId ||
					issuer.backendPrincipalId !==
						allocation.binding.initial.backendPrincipalId
				) {
					return unknown();
				}
				return issuer;
			};
			const issuer = await readIssuer();
			assertLock();
			const issuerHash = executionCanonicalHash(
				"private-create-issuer",
				issuer,
			);
			const signers = await this.options.loadSigners(issuer);
			assertLock();
			const selected = await this.options.loadRecipe(issuer);
			assertLock();
			if (!signers || !selected) {
				return unknown();
			}
			const recipe = executionControllerRecipeSchema.parse(selected);
			if (
				recipe.platformControllerSha256 !== EXECUTION_CONTROLLER_HELPER_SHA256
			) {
				return unknown();
			}
			const client = new ExecutionProofClient({
				origin: issuer.publicMetadata.backendOrigin,
				requestSigner: signers.request,
				readCurrentTrust: async () => {
					const current = await readIssuer();
					assertLock();
					if (
						executionCanonicalHash("private-create-issuer", current) !==
						issuerHash
					) {
						return unknown();
					}
					return {
						backendDeploymentId: current.backendDeploymentId,
						organizationId: current.organizationId,
						projectId: current.projectId,
						trustedBackendOwnerId: current.trustedBackendOwnerId,
						backendPrincipalId: current.backendPrincipalId,
						allocationIssuerId: current.id,
						delegationHash: current.publicMetadata.delegationHash,
						keys: current.publicMetadata.keys,
					};
				},
				transport: this.options.transport,
				clock: now,
			});
			const checkState = async (custody = false) => {
				assertLock();
				const parentRaw = await store.allocation(scope);
				assertLock();
				const row = await store.attempt(scope, attemptId);
				assertLock();
				if (!parentRaw || !row) {
					return unknown();
				}
				const parent = executionAllocationRecordSchema.parse(parentRaw),
					current = executionAttemptRecordSchema.parse(row);
				assertExecutionWorkspaceRecoveryBinding(current);
				if (
					!executionAttemptMatchesAllocation(parent, current) ||
					parent.currentAttemptId !== attemptId ||
					parent.casRevision !== allocation.casRevision ||
					current.casRevision !== attempt.casRevision ||
					current.providerHandle !== attempt.providerHandle ||
					!current.active ||
					(!custody &&
						(parent.status === "closed" ||
							now() >= parent.originalExecutionExpiresAt)) ||
					executionCanonicalHash("private-create-record", {
						parent: parent.binding,
						attempt: current.binding,
						provider: current.provider,
					}) !== immutable ||
					executionCanonicalHash("private-create-journal", current.journal) !==
						executionCanonicalHash("private-create-journal", attempt.journal) ||
					Object.entries(current.journal.slots).some(
						([name, slot]) =>
							(slot?.state === "intent" || slot?.state === "unknown") &&
							(name !== "create" || slot.state !== "intent"),
					)
				) {
					return unknown();
				}
			};
			const authorize = async () => {
				await checkState();
				assertLock();
				const start = now(),
					mono = performance.now(),
					subject = attempt.binding.source;
				const proof = await client.request(
					"originalAdmissionReceiptId" in subject
						? "initial-admission"
						: "recovery-admission",
					subject,
				);
				assertLock();
				if (
					proof.proof.policyPublicationHash !== recipe.policyPublicationHash ||
					proof.proof.configurationPolicyRevision !==
						recipe.configurationPolicyRevision
				) {
					return unknown();
				}
				const budget = Math.min(30000, proof.expiresAt - start);
				const assertTime = () => {
					const wall = now(),
						elapsed = performance.now() - mono;
					if (
						!Number.isSafeInteger(wall) ||
						!Number.isFinite(elapsed) ||
						elapsed < 0 ||
						elapsed >= budget ||
						budget <= 0 ||
						wall < start ||
						wall < proof.issuedAt ||
						wall - start >= budget ||
						wall >= proof.expiresAt ||
						wall >= allocation.originalExecutionExpiresAt
					) {
						return unknown();
					}
				};
				const assertFresh = () => {
					assertLock();
					assertTime();
				};
				assertFresh();
				await checkState();
				assertFresh();
				return { assertFresh, assertTime, expiresAt: proof.expiresAt };
			};
			const admission = await authorize();
			admission.assertFresh();
			const previous = attempt.journal.slots.create;
			const receipt = (): PrivateExecutionCreationReceipt => {
				const slot = attempt.journal.slots.create,
					creation = attempt.journal.creation;
				if (
					!slot ||
					slot.state !== "committed" ||
					!slot.receiptId ||
					!slot.evidenceHash ||
					!slot.completedAt ||
					!attempt.providerHandle ||
					!creation ||
					executionCanonicalHash(
						"private-controller-recipe",
						creation.recipe,
					) !== executionCanonicalHash("private-controller-recipe", recipe)
				) {
					return unknown();
				}
				const expectedEvidence = executionCanonicalHash(
					"private-physical-create-receipt",
					{
						context: creation,
						handle: attempt.providerHandle,
						requestHash: slot.requestHash,
						key: slot.idempotencyKey,
					},
				);
				if (slot.evidenceHash !== expectedEvidence) {
					return unknown();
				}
				return {
					allocationId: allocation.id,
					attemptId,
					physicalSandboxId: attempt.physicalSandboxId,
					providerHandle: attempt.providerHandle,
					receiptId: slot.receiptId,
					requestHash: slot.requestHash,
					originalExecutionExpiresAt: allocation.originalExecutionExpiresAt,
					providerExpiryVerified: false,
				};
			};
			if (previous?.state === "committed") {
				admission.assertFresh();
				return { receipt: receipt(), assertTime: admission.assertTime };
			}
			if (
				previous ||
				attempt.providerHandle !== null ||
				attempt.status !== "reserved" ||
				allocation.originalExecutionExpiresAt - now() > 86400000
			) {
				return unknown();
			}
			// Fit the ENTIRE authorised dispatch window plus the actual client provision timeout.
			// This is conservative request metadata, NOT proof of provider acceptedAt/absolute expiry.
			// Late/ambiguous acceptance remains held until independently confirmed physical erase.
			// Never mutate an already reserved TTL/body.
			const ttlSeconds = remainingLeaseTtlSeconds(
				allocation.originalExecutionExpiresAt,
				admission.expiresAt + PROVISION_TIMEOUT_MS,
			);
			let reserved = false,
				received = false;
			try {
				const launch = runtime.launch;
				admission.assertFresh();
				const handle = await Reflect.apply(launch, runtime, [
					{
						id: attempt.sandboxId,
						projectId: attempt.projectId,
						image: "private-controller-native",
						volumeName: "private-controller-native",
						env: {},
						controllerBootstrapOnly: true,
						...("originalAdmissionReceiptId" in attempt.binding.source
							? { freshInitialNoSnapshots: true as const }
							: {}),
						assertCreateAuthorized: admission.assertFresh,
						capabilityProfile: "isolated",
						absoluteExpiresAt: allocation.originalExecutionExpiresAt,
						ttlSeconds,
						template: recipe.template,
						templateSnapshotId: recipe.snapshotId,
						machineType: recipe.machineType,
						reserveCreation: async (
							requestHash: string,
							binding:
								| { snapshotId: string | null; profile: string | null }
								| undefined,
							context: unknown,
						) => {
							admission.assertFresh();
							await checkState();
							admission.assertFresh();
							if (
								reserved ||
								received ||
								!binding ||
								binding.snapshotId !== recipe.snapshotId ||
								binding.profile !== "isolated" ||
								!context ||
								typeof context !== "object"
							) {
								return unknown();
							}
							const value = context as Record<string, unknown>;
							if (
								value.provider !== "boat" ||
								value.providerOrg !== recipe.providerOrg ||
								value.template !== recipe.template ||
								value.snapshotId !== recipe.snapshotId ||
								value.machineType !== recipe.machineType ||
								value.absoluteExpiresAt !==
									allocation.originalExecutionExpiresAt ||
								value.ttlSeconds !== ttlSeconds
							) {
								return unknown();
							}
							const creation = executionCreationContextSchema.parse({
								schemaVersion: 2,
								requestHash,
								recipe,
								absoluteExpiresAt: value.absoluteExpiresAt,
								requestedAt: value.requestedAt,
								ttlSeconds: value.ttlSeconds,
							});
							const key = `private-create:${randomUUID()}`;
							const next = executionAttemptRecordSchema.parse({
								...attempt,
								status: "allocating",
								casRevision: attempt.casRevision + 1,
								journal: {
									...attempt.journal,
									creation,
									slots: {
										...attempt.journal.slots,
										create: {
											requestHash,
											idempotencyKey: key,
											state: "intent",
										},
									},
								},
							});
							admission.assertFresh();
							await store.updateAttempt(
								scope,
								attempt.casRevision,
								next,
								admission.assertFresh,
							);
							admission.assertFresh();
							attempt = next;
							reserved = true;
							await checkState();
							admission.assertFresh();
							return key;
						},
						onAllocated: async (allocated: string) => {
							// Store positive custody even if execution admission was revoked/expired AFTER the POST.
							assertLock();
							await checkState(true);
							assertLock();
							if (
								!reserved ||
								received ||
								typeof allocated !== "string" ||
								!/^[A-Za-z0-9_.:-]{1,200}$/.test(allocated)
							) {
								return unknown();
							}
							const slot = attempt.journal.slots.create!;
							const evidenceHash = executionCanonicalHash(
								"private-physical-create-receipt",
								{
									context: attempt.journal.creation,
									handle: allocated,
									requestHash: slot.requestHash,
									key: slot.idempotencyKey,
								},
							);
							const next = executionAttemptRecordSchema.parse({
								...attempt,
								providerHandle: allocated,
								casRevision: attempt.casRevision + 1,
								journal: {
									...attempt.journal,
									slots: {
										...attempt.journal.slots,
										create: {
											...slot,
											state: "committed",
											receiptId: randomUUID(),
											evidenceHash,
											completedAt: now(),
										},
									},
								},
							});
							await store.updateAttempt(
								scope,
								attempt.casRevision,
								next,
								assertLock,
							);
							assertLock();
							attempt = next;
							received = true;
						},
					},
				]);
				admission.assertFresh();
				await checkState();
				admission.assertFresh();
				if (!received || handle !== attempt.providerHandle) {
					return unknown();
				}
				return { receipt: receipt(), assertTime: admission.assertTime };
			} catch {
				// Intent remains authoritative after any uncertain POST/ACK/commit. No retry, adoption or replacement.
				try {
					assertLock();
					const current = await store.attempt(scope, attemptId);
					assertLock();
					if (current && current.journal.slots.create?.state === "intent") {
						const held: ExecutionAttemptRecord = {
							...current,
							status: "unknown",
							casRevision: current.casRevision + 1,
							journal: {
								...current.journal,
								slots: {
									...current.journal.slots,
									create: { ...current.journal.slots.create, state: "unknown" },
								},
							},
						};
						await store.updateAttempt(
							scope,
							current.casRevision,
							held,
							assertLock,
						);
					}
				} catch {
					/* Durable original intent/hold survives loss of DB authority. */
				}
				return unknown();
			}
		});
		result.assertTime();
		return result.receipt;
	}
}

async function configuredRecipe(
	issuer: TrustedExecutionIssuer,
): Promise<Recipe | null> {
	const raw = process.env.PLOY_EXECUTION_CONTROLLER_RECIPES_JSON;
	if (!raw || Buffer.byteLength(raw) > 65536) {
		return null;
	}
	try {
		const values = parseExecutionJson(raw);
		if (!values || typeof values !== "object" || Array.isArray(values)) {
			return null;
		}
		return executionControllerRecipeSchema.parse(
			(values as Record<string, unknown>)[issuer.backendDeploymentId],
		);
	} catch {
		return null;
	}
}
/** Real store + provider + server-only keys/recipe composition; deliberately no route/startup activation. */
export function createPrivatePlatformExecutionProvisioner(
	runtime: BoatRuntime,
) {
	const controller = createPrivatePlatformExecutionControllerService(runtime);
	const allocate = async (scope: ExecutionLedgerScope, attemptId: string) => {
		const certificate = await assertNativeResourceOwnerGrowth(scope, attemptId);
		const native = certificate.projection.native;
		const scopedRuntime: PrivateExecutionAllocationOptions["runtime"] = {
			name: runtime.name,
			launch: (spec) =>
				runtime.launch({
					...spec,
					privateNativeOrganizationId: native.organizationId,
				}),
			absoluteLeaseReceipt: (recordId) =>
				runtime.absoluteLeaseReceipt(recordId),
		};
		const allocation = new PrivateExecutionAllocationService({
			store: executionGrowthLedgerStore,
			runtime: scopedRuntime,
			loadSigners: loadControllerSigners,
			loadRecipe: async (issuer) => {
				assertResourceOwnerCertificateIssuer(issuer, certificate);
				const recipe = await configuredRecipe(issuer);
				// Explicit server recipe must already name the actual certified ID; never silently substitute an alias.
				if (
					!recipe ||
					recipe.providerOrg !== native.organizationId ||
					recipe.template !== native.templateName ||
					recipe.snapshotId !== native.templateSnapshotId
				) {
					return null;
				}
				return recipe;
			},
		});
		return await allocation.allocate(scope, attemptId);
	};
	return {
		allocate,
		provision: async (
			scope: ExecutionLedgerScope,
			attemptId: string,
		): Promise<ControllerReadyEvidence> => {
			await allocate(scope, attemptId);
			return await controller.install(scope, attemptId);
		},
	};
}

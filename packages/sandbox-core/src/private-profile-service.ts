import { randomUUID } from "node:crypto";

import { PRIVATE_PROFILE_MAX_TTL_SECONDS } from "@meetploy/shared";

import {
	assertLeaseStopReceipt,
	executionLeaseScopeHash,
	validateExecutionLease,
	type ExecutionLeaseBinding,
	type LeaseStopReceipt,
} from "./execution-lease.js";
import {
	assertPrivateIdentifier,
	openPrivateProfile,
	PrivateProfileError,
	PROFILE_EXPIRY_BUFFER_MS,
	sealPrivateProfile,
	validateProfileBinding,
	type PrivateProfileBinding,
	type PrivateProfilePayload,
} from "./private-profile.js";

import type { RuntimeDeletionReceipt } from "./runtime.js";

export type PrivateLeaseStatus =
	| "reserved"
	| "provisioning"
	| "ready"
	| "stopping"
	| "stopped"
	| "revoked"
	| "expired"
	| "failed";
export interface StoredPrivateProfile extends PrivateProfileBinding {
	ciphertext: string;
	files: string[];
	createdAt: number;
	revokedAt: number | null;
}
export interface StoredExecutionLease extends ExecutionLeaseBinding {
	requestedExpiresAt: number;
	scopeHash: string;
	status: PrivateLeaseStatus;
	sourceHash?: string;
	protection?: Record<string, unknown>;
	stopReceipt?: LeaseStopReceipt;
	deletionReceipt?: RuntimeDeletionReceipt & {
		leaseId: string;
		sandboxId: string;
		scopeHash: string;
	};
	provisioningReceipt?: {
		provider: string;
		handle: string;
		acquiredAt: number;
	};
}
export interface PrivateConnectionScope {
	organizationId: string;
	projectId: string;
	ownerId: string;
	connectionId: string;
}
export interface PrivateConnectionState {
	version: number;
	revokedThroughVersion: number;
	nextProfileGeneration: number;
}
export interface PrivateProfileStore {
	withConnectionLock: <T>(
		scope: PrivateConnectionScope,
		run: () => Promise<T>,
	) => Promise<T>;
	connection: (
		scope: PrivateConnectionScope,
	) => Promise<PrivateConnectionState | null>;
	saveConnection: (
		scope: PrivateConnectionScope,
		state: PrivateConnectionState,
	) => Promise<void>;
	profile: (
		projectId: string,
		profileId: string,
	) => Promise<StoredPrivateProfile | null>;
	saveProfile: (profile: StoredPrivateProfile) => Promise<void>;
	lease: (
		projectId: string,
		leaseId: string,
	) => Promise<StoredExecutionLease | null>;
	activeLease: (
		scope: PrivateConnectionScope,
	) => Promise<StoredExecutionLease | null>;
	/** Must atomically persist the lease and a sandbox-level immutable scope reference, before any launch. */
	reserveLease: (lease: StoredExecutionLease) => Promise<void>;
	saveLease: (lease: StoredExecutionLease) => Promise<void>;
	/** Enumerate persistent sandbox references, not the API lease table. Missing API rows are not authority to resume. */
	sandboxLeases: (
		scope: PrivateConnectionScope,
		throughVersion: number,
	) => Promise<StoredExecutionLease[]>;
	/** Persist connection/profile/lease fences before contacting a runtime; never cascade away sandbox references. */
	fenceConnection: (
		scope: PrivateConnectionScope,
		throughVersion: number,
		now: number,
	) => Promise<void>;
}
export interface ProtectedProfilePlatform {
	readonly sourceHash: string;
	/** Policy/evidence comes from platform storage, never the caller's proof flags. */
	capability: (
		projectId: string,
	) => Promise<{ available: boolean; reason: string }>;
	policyNotAfter: (projectId: string, now: number) => Promise<number>;
	initialize: (
		lease: StoredExecutionLease,
		profile: StoredPrivateProfile,
		payload: PrivateProfilePayload,
	) => Promise<{ protection: Record<string, unknown>; sourceHash: string }>;
	/** Cleanup is allowed after revocation/expiry. It must fence launch admission and confirm process/storage removal. */
	stop: (lease: StoredExecutionLease) => Promise<LeaseStopReceipt>;
}
export interface ProfileProvisionInput
	extends Omit<PrivateProfileBinding, "profileId" | "generation">,
		PrivateProfilePayload {}
export interface ProfileLeaseInput {
	leaseId: string;
	taskId: string;
	attemptId: string;
	epoch: number;
	leaseEpoch: number;
	sandboxId: string;
	expiresAt: number;
}
function connectionScope(
	profile: PrivateConnectionScope,
): PrivateConnectionScope {
	return {
		organizationId: profile.organizationId,
		projectId: profile.projectId,
		ownerId: profile.ownerId,
		connectionId: profile.connectionId,
	};
}
function scopeMatches(
	a: PrivateConnectionScope,
	b: PrivateConnectionScope,
): boolean {
	return (
		a.organizationId === b.organizationId &&
		a.projectId === b.projectId &&
		a.ownerId === b.ownerId &&
		a.connectionId === b.connectionId
	);
}
export function privateProfileMetadata(profile: StoredPrivateProfile) {
	const { ciphertext: _ciphertext, files, ...binding } = profile;
	return {
		...binding,
		files: files.map((name) => ({ name, readonly: true as const })),
	};
}
export function executionLeaseMetadata(lease: StoredExecutionLease) {
	const {
		revokedAt: _revokedAt,
		requestedExpiresAt: _requestedExpiresAt,
		provisioningReceipt: _provisioningReceipt,
		deletionReceipt: _deletionReceipt,
		expiresAt,
		...meta
	} = lease;
	return {
		...meta,
		hardNotAfter: expiresAt,
		...(lease.protection ? { protectionKind: "root-owned-file" as const } : {}),
	};
}
export class PrivateProfileService {
	public constructor(
		private readonly store: PrivateProfileStore,
		private readonly platform: ProtectedProfilePlatform,
		private readonly keys: () => readonly Buffer[],
		private readonly clock: () => number = Date.now,
	) {}
	public async provision(input: ProfileProvisionInput) {
		const now = this.clock();
		if (
			input.expiresAt <= now + PROFILE_EXPIRY_BUFFER_MS ||
			input.expiresAt > now + PRIVATE_PROFILE_MAX_TTL_SECONDS * 1000
		) {
			throw new PrivateProfileError("PROFILE_EXPIRED");
		}
		const scope = connectionScope(input);
		return await this.store.withConnectionLock(scope, async () => {
			const state = (await this.store.connection(scope)) ?? {
				version: input.version,
				revokedThroughVersion: 0,
				nextProfileGeneration: 1,
			};
			if (
				input.version <= state.revokedThroughVersion ||
				input.version < state.version
			) {
				throw new PrivateProfileError("PROFILE_REVOKED");
			}
			if (
				input.version !== state.version &&
				(await this.store.activeLease(scope))
			) {
				throw new PrivateProfileError("CONNECTION_BUSY");
			}
			const profile: StoredPrivateProfile = {
				...input,
				profileId: randomUUID(),
				generation: state.nextProfileGeneration,
				createdAt: now,
				revokedAt: null,
				ciphertext: "",
				files: input.files.map((file) => file.name),
			};
			validateProfileBinding(profile);
			profile.ciphertext = sealPrivateProfile(
				profile,
				{ files: input.files },
				this.keys()[0],
			);
			await this.store.saveConnection(scope, {
				...state,
				version: input.version,
				nextProfileGeneration: state.nextProfileGeneration + 1,
			});
			await this.store.saveProfile(profile);
			return privateProfileMetadata(profile);
		});
	}
	public async metadata(projectId: string, profileId: string) {
		return privateProfileMetadata(
			await this.requireProfile(projectId, profileId),
		);
	}
	public async leaseMetadata(projectId: string, leaseId: string) {
		return executionLeaseMetadata(await this.requireLease(projectId, leaseId));
	}
	public async reserve(
		projectId: string,
		profileId: string,
		input: ProfileLeaseInput,
	) {
		const profile = await this.requireProfile(projectId, profileId);
		const scope = connectionScope(profile);
		return await this.store.withConnectionLock(scope, async () => {
			const now = this.clock();
			if (!Number.isSafeInteger(input.expiresAt) || input.expiresAt <= now) {
				throw new PrivateProfileError("LEASE_INVALID");
			}
			const state = await this.store.connection(scope);
			if (
				!state ||
				profile.revokedAt !== null ||
				profile.version <= state.revokedThroughVersion ||
				profile.version !== state.version
			) {
				throw new PrivateProfileError("PROFILE_REVOKED");
			}
			const existing = await this.store.lease(projectId, input.leaseId);
			if (existing) {
				if (
					existing.profileId !== profileId ||
					existing.taskId !== input.taskId ||
					existing.attemptId !== input.attemptId ||
					existing.epoch !== input.epoch ||
					existing.leaseEpoch !== input.leaseEpoch ||
					existing.sandboxId !== input.sandboxId ||
					input.expiresAt !== existing.requestedExpiresAt
				) {
					throw new PrivateProfileError("LEASE_INVALID");
				}
				return executionLeaseMetadata(existing);
			}
			if (await this.store.activeLease(scope)) {
				throw new PrivateProfileError("CONNECTION_BUSY");
			}
			const expiresAt = Math.min(
				input.expiresAt,
				profile.expiresAt - PROFILE_EXPIRY_BUFFER_MS,
				await this.platform.policyNotAfter(projectId, now),
			);
			const lease: StoredExecutionLease = {
				leaseId: input.leaseId,
				organizationId: profile.organizationId,
				projectId,
				ownerId: profile.ownerId,
				connectionId: profile.connectionId,
				profileId,
				version: profile.version,
				generation: profile.generation,
				family: profile.family,
				provider: profile.provider,
				leaseEpoch: input.leaseEpoch,
				taskId: input.taskId,
				attemptId: input.attemptId,
				epoch: input.epoch,
				sandboxId: input.sandboxId,
				expiresAt,
				requestedExpiresAt: input.expiresAt,
				revokedAt: null,
				scopeHash: "",
				status: "reserved",
			};
			this.validate(lease, profile, state, now);
			lease.scopeHash = executionLeaseScopeHash(lease);
			await this.store.reserveLease(lease);
			return executionLeaseMetadata(lease);
		});
	}
	public async launch(
		projectId: string,
		leaseId: string,
		sandboxConfirmation: string,
	) {
		const initial = await this.requireLease(projectId, leaseId);
		const profile = await this.requireProfile(projectId, initial.profileId);
		const scope = connectionScope(profile);
		return await this.store.withConnectionLock(scope, async () => {
			const lease = await this.requireLease(projectId, leaseId);
			const state = await this.store.connection(scope);
			if (lease.sandboxId !== sandboxConfirmation || !state) {
				throw new PrivateProfileError("LEASE_INVALID");
			}
			this.validate(lease, profile, state, this.clock());
			if (
				lease.status === "ready" &&
				lease.sourceHash !== this.platform.sourceHash
			) {
				throw new PrivateProfileError("PROTECTION_UNAVAILABLE");
			}
			if (lease.status === "ready") {
				return executionLeaseMetadata(lease);
			}
			if (lease.status !== "reserved") {
				throw new PrivateProfileError("PRIVATE_PROFILE_OPERATION_UNCERTAIN");
			}
			if (!(await this.platform.capability(projectId)).available) {
				throw new PrivateProfileError("PROTECTION_UNAVAILABLE");
			}
			lease.status = "provisioning";
			await this.store.saveLease(lease);
			try {
				const proof = await this.platform.initialize(
					lease,
					profile,
					openPrivateProfile(profile, profile.ciphertext, this.keys()),
				);
				if (proof.sourceHash !== this.platform.sourceHash) {
					throw new PrivateProfileError("PROTECTION_UNAVAILABLE");
				}
				this.validate(lease, profile, state, this.clock());
				lease.status = "ready";
				lease.protection = proof.protection;
				lease.sourceHash = proof.sourceHash;
				await this.store.saveLease(lease);
				return executionLeaseMetadata(lease);
			} catch (error) {
				const saved = await this.store.lease(projectId, leaseId);
				if (saved) {
					lease.provisioningReceipt = saved.provisioningReceipt;
					lease.protection = saved.protection;
					lease.sourceHash = saved.sourceHash;
				}
				lease.status = "failed";
				await this.store.saveLease(lease);
				if (error instanceof PrivateProfileError) {
					throw error;
				}
				throw new PrivateProfileError("PRIVATE_PROFILE_OPERATION_UNCERTAIN");
			}
		});
	}
	public async assertExecution(projectId: string, leaseId: string) {
		const lease = await this.requireLease(projectId, leaseId);
		const profile = await this.requireProfile(projectId, lease.profileId);
		const state = await this.store.connection(connectionScope(profile));
		if (
			lease.status === "ready" &&
			lease.sourceHash !== this.platform.sourceHash
		) {
			throw new PrivateProfileError("PROTECTION_UNAVAILABLE");
		}
		if (!state || lease.status !== "ready") {
			throw new PrivateProfileError("LEASE_REVOKED");
		}
		this.validate(lease, profile, state, this.clock());
		return lease;
	}
	public async stop(
		projectId: string,
		leaseId: string,
		sandboxConfirmation: string,
	) {
		const initial = await this.requireLease(projectId, leaseId);
		const scope = {
			organizationId: initial.organizationId,
			projectId,
			ownerId: initial.ownerId,
			connectionId: initial.connectionId,
		};
		return await this.store.withConnectionLock(scope, async () => {
			const lease = await this.requireLease(projectId, leaseId);
			if (lease.sandboxId !== sandboxConfirmation) {
				throw new PrivateProfileError("LEASE_INVALID");
			}
			return await this.stopLease(lease);
		});
	}
	public async revoke(scope: PrivateConnectionScope, throughVersion: number) {
		for (const value of Object.values(scope)) {
			assertPrivateIdentifier(value);
		}
		if (!Number.isSafeInteger(throughVersion) || throughVersion < 1) {
			throw new PrivateProfileError("PROFILE_INVALID");
		}
		return await this.store.withConnectionLock(scope, async () => {
			const now = this.clock();
			const state = (await this.store.connection(scope)) ?? {
				version: throughVersion,
				revokedThroughVersion: 0,
				nextProfileGeneration: 1,
			};
			await this.store.saveConnection(scope, {
				...state,
				revokedThroughVersion: Math.max(
					state.revokedThroughVersion,
					throughVersion,
				),
			});
			await this.store.fenceConnection(scope, throughVersion, now);
			const references = await this.store.sandboxLeases(scope, throughVersion);
			const receipts: LeaseStopReceipt[] = [];
			let incomplete = false;
			for (const lease of references) {
				if (
					!scopeMatches(scope, {
						organizationId: lease.organizationId,
						projectId: lease.projectId,
						ownerId: lease.ownerId,
						connectionId: lease.connectionId,
					}) ||
					lease.version > throughVersion
				) {
					incomplete = true;
					continue;
				}
				try {
					receipts.push(await this.stopLease(lease));
				} catch {
					incomplete = true;
				}
			}
			if (incomplete) {
				throw new PrivateProfileError("REVOCATION_INCOMPLETE");
			}
			return {
				ownerId: scope.ownerId,
				connectionId: scope.connectionId,
				version: throughVersion,
				fenceInstalled: true as const,
				receipts,
			};
		});
	}
	private async stopLease(
		lease: StoredExecutionLease,
	): Promise<LeaseStopReceipt> {
		if (lease.stopReceipt) {
			this.assertDeletionCompletion(lease);
			assertLeaseStopReceipt(lease.stopReceipt);
			return lease.stopReceipt;
		}
		lease.revokedAt = this.clock();
		lease.status = "stopping";
		await this.store.saveLease(lease);
		const receipt = await this.platform.stop(lease);
		this.assertDeletionCompletion(lease);
		assertLeaseStopReceipt(receipt);
		if (
			receipt.leaseId !== lease.leaseId ||
			receipt.scopeHash !== lease.scopeHash ||
			receipt.sandboxId !== lease.sandboxId
		) {
			throw new PrivateProfileError("REVOCATION_INCOMPLETE");
		}
		lease.status = "stopped";
		lease.stopReceipt = receipt;
		await this.store.saveLease(lease);
		return receipt;
	}
	private validate(
		lease: StoredExecutionLease,
		profile: StoredPrivateProfile,
		state: PrivateConnectionState,
		now: number,
	) {
		validateExecutionLease(
			lease,
			{
				profile,
				profileRevokedAt: profile.revokedAt,
				connectionRevokedAt:
					lease.version <= state.revokedThroughVersion ? now : null,
				connectionGeneration: state.version,
				sandboxId: lease.sandboxId,
				taskId: lease.taskId,
				attemptId: lease.attemptId,
				epoch: lease.epoch,
				leaseEpoch: lease.leaseEpoch,
			},
			now,
		);
	}
	private async requireProfile(projectId: string, profileId: string) {
		const profile = await this.store.profile(projectId, profileId);
		if (!profile) {
			throw new PrivateProfileError("PROFILE_NOT_FOUND");
		}
		return profile;
	}
	private async requireLease(projectId: string, leaseId: string) {
		const lease = await this.store.lease(projectId, leaseId);
		if (!lease) {
			throw new PrivateProfileError("LEASE_NOT_FOUND");
		}
		return lease;
	}

	private assertDeletionCompletion(lease: StoredExecutionLease): void {
		const receipt = lease.deletionReceipt;
		if (!receipt) {
			return;
		}
		if (
			receipt.leaseId !== lease.leaseId ||
			receipt.sandboxId !== lease.sandboxId ||
			receipt.scopeHash !== lease.scopeHash ||
			receipt.status !== "completed" ||
			!Number.isSafeInteger(receipt.completedAt) ||
			!receipt.completedAt ||
			receipt.completedAt <= 0
		) {
			throw new PrivateProfileError("REVOCATION_INCOMPLETE");
		}
	}
}

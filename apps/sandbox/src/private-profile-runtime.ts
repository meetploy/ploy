import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { posix } from "node:path";

import { db } from "@meetploy/db";
import {
	assertPrivateIdentifier,
	PrivateProfileError,
	PrivateProfileService,
	remainingLeaseTtlSeconds,
	shellQuote,
	validateExecutionLease,
	type PrivateProfilePayload,
	type SandboxManager,
	type SandboxManagerOptions,
	type SandboxRecord,
	type SandboxRuntime,
	type SandboxStore,
	type StoredExecutionLease,
	type StoredPrivateProfile,
	PROFILE_WATCHDOG_MARGIN_MS,
	openPrivateProfile,
	SandboxLaunchError,
} from "@meetploy/sandbox-core";
import { isPrivateProfilePolicyTtl } from "@meetploy/shared";

import { PRIVATE_PROFILE_HELPER_SOURCE } from "./private-profile-install.js";
import { PRIVATE_PROFILE_SOURCE_SHA256 } from "./private-profile-source.js";
import { privateProfileStore } from "./private-profile-store.js";

import type { SandboxLaunchOptions, SandboxScope } from "@meetploy/shared";

const proofContext = new AsyncLocalStorage<string>();

const initContext = new AsyncLocalStorage<{
	lease: StoredExecutionLease;
	profile: StoredPrivateProfile;
	payload: PrivateProfilePayload;
}>();
function profileKeys() {
	const keys = process.env.ENCRYPTION_KEY?.split(",")
		.map((key) => Buffer.from(key.trim()))
		.filter((key) => key.length > 0);
	if (!keys?.length || keys.some((key) => key.length < 32)) {
		throw new PrivateProfileError("PROFILE_AUTHENTICATION_FAILED");
	}
	return keys;
}
const node =
	"/usr/bin/sudo -n /usr/bin/env -i PATH=/usr/local/bin:/usr/bin:/bin node";
const scopeFor = (lease: StoredExecutionLease): SandboxScope => ({
	organizationId: lease.organizationId,
	projectId: lease.projectId,
	bindingName: "",
	externalId: lease.sandboxId,
});
export function createPrivateProfileExecution(
	runtime: SandboxRuntime,
	getManager: () => SandboxManager,
	getStore: () => SandboxStore,
) {
	const sourceHash = PRIVATE_PROFILE_SOURCE_SHA256;
	async function capability(projectId: string) {
		if (runtime.name !== "boat") {
			return {
				available: false,
				reason: "HOSTED_BOAT_BACKEND_REQUIRED",
				protectionKind: "root-owned-file" as const,
				sourceHash,
			};
		}
		if (proofContext.getStore() === projectId) {
			return {
				available: true,
				reason: "INTERNAL_DUMMY_PROOF_EXECUTION_ONLY",
				protectionKind: "root-owned-file" as const,
				sourceHash,
			};
		}
		const policy = await db.query.sandboxProjectPolicy.findFirst({
			where: { projectId },
		});
		const rows = await db.query.privateProfileProtectionEvidence.findMany({
			where: {
				projectId,
				sourceHash,
				provider: "boat",
				templateSnapshotId: policy?.templateSnapshotId ?? "",
			},
		});
		const evidence = rows.find(
			(row) =>
				row.observations.kind === "hosted-kernel-and-absolute-expiry" &&
				row.observations.createTtlClipped === true &&
				row.observations.resumeTtlClipped === true &&
				row.observations.rootWatchdogExpired === true &&
				row.observations.providerStopped === true &&
				row.observations.profileRemoved === true &&
				row.observations.platformControlWriteDenied === true &&
				row.observations.nativePromptsSubmitted === 0,
		);
		return {
			available: Boolean(evidence),
			reason: evidence
				? "HOSTED_PROOF_RECORDED"
				: "HOSTED_KERNEL_AND_ABSOLUTE_EXPIRY_PROOF_REQUIRED",
			protectionKind: "root-owned-file" as const,
			sourceHash,
		};
	}
	async function policyNotAfter(projectId: string, now: number) {
		const policy = await db.query.sandboxProjectPolicy.findFirst({
			where: { projectId },
		});
		const limits = policy?.provenance?.executionLimits;
		const ttl =
			limits && typeof limits === "object" && "ttlSeconds" in limits
				? limits.ttlSeconds
				: undefined;
		if (
			!policy ||
			policy.disabledAt ||
			policy.provider !== "boat" ||
			!isPrivateProfilePolicyTtl(ttl)
		) {
			throw new PrivateProfileError("PROTECTION_UNAVAILABLE");
		}
		return now + ttl * 1000;
	}
	const service = new PrivateProfileService(
		privateProfileStore,
		{
			sourceHash,
			capability,
			policyNotAfter,
			initialize: async (lease, profile, payload) => {
				try {
					await initContext.run({ lease, profile, payload }, async () => {
						await getManager().ensureRunning(scopeFor(lease), undefined);
					});
				} catch (error) {
					if (
						error instanceof SandboxLaunchError &&
						error.context.containerId
					) {
						const saved = (await privateProfileStore.lease(
							lease.projectId,
							lease.leaseId,
						)) ?? { ...lease };
						saved.provisioningReceipt = {
							provider: runtime.name,
							handle: error.context.containerId,
							acquiredAt: Date.now(),
						};
						await privateProfileStore.saveLease(saved);
					}
					throw error;
				}
				const saved = await privateProfileStore.lease(
					lease.projectId,
					lease.leaseId,
				);
				if (!saved?.protection || saved.sourceHash !== sourceHash) {
					throw new PrivateProfileError("PROTECTION_UNAVAILABLE");
				}
				return { protection: saved.protection, sourceHash };
			},
			stop: async (lease) => {
				const scope = scopeFor(lease);
				const store = getStore();
				const run = async () => {
					const record = await store.find(scope);
					if (
						!record?.protectedLease ||
						record.protectedLease.leaseId !== lease.leaseId ||
						record.protectedLease.scopeHash !== lease.scopeHash
					) {
						throw new PrivateProfileError("REVOCATION_INCOMPLETE");
					}
					const fallback = record.protectedLease.provisioningReceipt;
					const deletion =
						record.protectedLease.deletionReceipt ?? lease.deletionReceipt;
					if (
						deletion &&
						(deletion.leaseId !== lease.leaseId ||
							deletion.sandboxId !== lease.sandboxId ||
							deletion.scopeHash !== lease.scopeHash ||
							deletion.provider !== runtime.name)
					) {
						throw new PrivateProfileError("REVOCATION_INCOMPLETE");
					}
					const handle =
						record.containerId ??
						(record.creationAttempt?.provider === runtime.name
							? record.creationAttempt.allocatedHandle
							: null) ??
						(fallback?.provider === runtime.name ? fallback.handle : null) ??
						deletion?.handle ??
						null;
					if (!handle) {
						if (record.creationAttempt) {
							throw new PrivateProfileError("REVOCATION_INCOMPLETE");
						}
						return {
							leaseId: lease.leaseId,
							scopeHash: lease.scopeHash,
							sandboxId: lease.sandboxId,
							stopped: true,
							descendantsStopped: true,
							profileRemoved: true,
							fenceInstalled: true,
							protectionKind:
								record.status === "destroyed"
									? ("root-owned-file" as const)
									: ("not-installed" as const),
						};
					}
					if (!deletion && (await runtime.state(handle)) === "running") {
						// A missing/partial helper is not treated as proof: full provider destruction below is mandatory.
						try {
							await runtime.exec(
								handle,
								`${node} ${shellQuote(`/run/ploy/controls/${lease.leaseId}.mjs`)} revoke ${shellQuote(lease.leaseId)}`,
								{ timeoutMs: 15000 },
							);
						} catch {}
					}
					if (
						!runtime.destroyTracked ||
						(deletion && deletion.handle !== handle)
					) {
						throw new PrivateProfileError("REVOCATION_INCOMPLETE");
					}
					if (deletion) {
						lease.deletionReceipt = deletion;
					}
					const erase = await runtime.destroyTracked(
						handle,
						deletion,
						async (receipt) => {
							if (
								receipt.provider !== runtime.name ||
								receipt.handle !== handle ||
								(deletion && receipt.operationId !== deletion.operationId)
							) {
								throw new PrivateProfileError("REVOCATION_INCOMPLETE");
							}
							lease.deletionReceipt = {
								...receipt,
								leaseId: lease.leaseId,
								sandboxId: lease.sandboxId,
								scopeHash: lease.scopeHash,
							};
							await privateProfileStore.saveLease(lease);
						},
					);
					if (
						erase.provider !== runtime.name ||
						erase.handle !== handle ||
						erase.status !== "completed" ||
						!Number.isSafeInteger(erase.completedAt) ||
						!erase.completedAt ||
						lease.deletionReceipt?.status !== "completed" ||
						lease.deletionReceipt.operationId !== erase.operationId ||
						lease.deletionReceipt.completedAt !== erase.completedAt
					) {
						throw new PrivateProfileError("REVOCATION_INCOMPLETE");
					}
					if ((await runtime.inspectState?.(handle)) !== "missing") {
						throw new PrivateProfileError("REVOCATION_INCOMPLETE");
					}
					await store.update(record.id, {
						status: "destroyed",
						containerId: null,
					});
					return {
						leaseId: lease.leaseId,
						scopeHash: lease.scopeHash,
						sandboxId: lease.sandboxId,
						stopped: true,
						descendantsStopped: true,
						profileRemoved: true,
						fenceInstalled: true,
						protectionKind: "root-owned-file" as const,
					};
				};
				return store.withLifecycleLock
					? await store.withLifecycleLock(scope, run)
					: await run();
			},
		},
		profileKeys,
	);
	async function validateBoot(lease: StoredExecutionLease) {
		const profile = await privateProfileStore.profile(
			lease.projectId,
			lease.profileId,
		);
		const state = await privateProfileStore.connection({
			organizationId: lease.organizationId,
			projectId: lease.projectId,
			ownerId: lease.ownerId,
			connectionId: lease.connectionId,
		});
		if (!profile || !state) {
			throw new PrivateProfileError("LEASE_REVOKED");
		}
		validateExecutionLease(
			lease,
			{
				profile,
				profileRevokedAt: profile.revokedAt,
				connectionRevokedAt:
					lease.version <= state.revokedThroughVersion ? Date.now() : null,
				connectionGeneration: state.version,
				sandboxId: lease.sandboxId,
				taskId: lease.taskId,
				attemptId: lease.attemptId,
				epoch: lease.epoch,
				leaseEpoch: lease.leaseEpoch,
			},
			Date.now(),
		);
	}
	async function resolveLease(
		scope: SandboxScope,
		existing: SandboxRecord | null,
		launch: SandboxLaunchOptions | undefined,
	) {
		if (!existing?.protectedLease) {
			return launch;
		}
		const ref = existing.protectedLease;
		const lease = await privateProfileStore.lease(scope.projectId, ref.leaseId);
		if (
			!lease ||
			lease.organizationId !== scope.organizationId ||
			lease.sandboxId !== scope.externalId ||
			lease.scopeHash !== ref.scopeHash
		) {
			throw new PrivateProfileError("LEASE_REVOKED");
		}
		const ctx = initContext.getStore();
		if (
			ctx?.lease.leaseId === lease.leaseId &&
			lease.status === "provisioning"
		) {
			await validateBoot(lease);
		} else {
			await service.assertExecution(scope.projectId, lease.leaseId);
		}
		return {
			...launch,
			ttlSeconds: remainingLeaseTtlSeconds(
				lease.expiresAt,
				Date.now(),
				launch?.ttlSeconds,
			),
		};
	}
	const operations: NonNullable<SandboxManagerOptions["protectedOperations"]> =
		{
			async cleanup(scope, record) {
				const lease = record.protectedLease;
				if (!lease) {
					throw new PrivateProfileError("LEASE_INVALID");
				}
				await service.stop(scope.projectId, lease.leaseId, scope.externalId);
			},
			async initialize(scope, record) {
				const ref = record.protectedLease;
				if (!ref || !record.containerId) {
					throw new PrivateProfileError("LEASE_INVALID");
				}
				let rootConfirmed = false;
				try {
					const check = await runtime.exec(
						record.containerId,
						"/usr/bin/sudo -n /usr/bin/env -i PATH=/usr/bin:/bin /usr/bin/id -u",
						{ timeoutMs: 10000 },
					);
					rootConfirmed =
						check.exitCode === 0 &&
						!check.truncated &&
						check.stdout.trim() === "0";
				} catch {}
				if (!rootConfirmed) {
					throw new PrivateProfileError("ROOT_EXEC_UNCONFIRMED");
				}
				let ctx = initContext.getStore();
				if (!ctx || ctx.lease.leaseId !== ref.leaseId) {
					// A resumed machine must re-arm its protected root component before any actor command.
					const lease = await service.assertExecution(
						scope.projectId,
						ref.leaseId,
					);
					const result = await runtime.exec(
						record.containerId,
						`${node} ${shellQuote(`/run/ploy/controls/${ref.leaseId}.mjs`)} resume ${shellQuote(ref.leaseId)}`,
						{ timeoutMs: 15000 },
					);
					if (result.exitCode === 0) {
						return;
					}
					const existingHelper = await runtime.exec(
						record.containerId,
						`/usr/bin/sudo -n /usr/bin/test -e ${shellQuote(`/run/ploy/controls/${ref.leaseId}.mjs`)}`,
						{ timeoutMs: 10000 },
					);
					if (existingHelper.exitCode !== 1) {
						throw new PrivateProfileError("PROTECTION_UNAVAILABLE");
					}
					const profile = await privateProfileStore.profile(
						scope.projectId,
						ref.profileId,
					);
					if (!profile) {
						throw new PrivateProfileError("PROFILE_NOT_FOUND");
					}
					ctx = {
						lease,
						profile,
						payload: openPrivateProfile(
							profile,
							profile.ciphertext,
							profileKeys(),
						),
					};
				}
				await validateBoot(ctx.lease);
				const transportDir = posix.dirname(runtime.secretEnvFile);
				const prepared = await runtime.exec(
					record.containerId,
					`umask 077; mkdir -p -- ${shellQuote(transportDir)} && chmod 700 -- ${shellQuote(transportDir)} && /usr/bin/id -u && /usr/bin/id -g`,
					{ timeoutMs: 10000 },
				);
				const transportIds = prepared.stdout.trim().split(/\s+/);
				const transportUid = Number(transportIds[0]),
					controlGid = Number(transportIds[1]);
				if (
					prepared.exitCode !== 0 ||
					transportIds.length !== 2 ||
					!Number.isSafeInteger(transportUid) ||
					!Number.isSafeInteger(controlGid) ||
					controlGid < 0 ||
					controlGid === 10001 ||
					transportUid < 0 ||
					transportUid === 10001
				) {
					throw new PrivateProfileError("PROTECTION_UNAVAILABLE");
				}
				const checkTransport = `const fs=require('node:fs');let p='';const uid=${transportUid};for(const part of ${JSON.stringify(transportDir)}.split('/').filter(Boolean)){p+='/'+part;const st=fs.lstatSync(p);if(!st.isDirectory()||st.isSymbolicLink()||![0,uid].includes(st.uid)||(st.mode&0o022)!==0)process.exit(1);}const st=fs.statSync(p);if((st.mode&0o777)!==0o700)process.exit(1);`;
				const checked = await runtime.exec(
					record.containerId,
					`${node} -e ${shellQuote(checkTransport)}`,
					{ timeoutMs: 10000 },
				);
				if (checked.exitCode !== 0) {
					throw new PrivateProfileError("PROTECTION_UNAVAILABLE");
				}
				const nonce = randomUUID();
				const helper = `${runtime.secretEnvFile}.profile-${nonce}.mjs`,
					input = `${runtime.secretEnvFile}.profile-${nonce}.json`;
				await runtime.writeFile(
					record.containerId,
					helper,
					PRIVATE_PROFILE_HELPER_SOURCE,
				);
				await runtime.writeFile(
					record.containerId,
					input,
					JSON.stringify({
						leaseId: ref.leaseId,
						profileId: ref.profileId,
						sandboxId: ref.sandboxId,
						scopeHash: ref.scopeHash,
						expiresAt: ref.expiresAt - PROFILE_WATCHDOG_MARGIN_MS,
						controlUid: transportUid,
						controlGid,
						files: ctx.payload.files,
					}),
				);
				await validateBoot(ctx.lease);
				const result = await runtime.exec(
					record.containerId,
					`trap ${shellQuote(`rm -f -- ${shellQuote(helper)} ${shellQuote(input)}`)} EXIT; ${node} ${shellQuote(helper)} install ${shellQuote(input)}`,
					{ timeoutMs: 20000 },
				);
				if (result.exitCode !== 0 || result.truncated) {
					throw new PrivateProfileError("PROTECTION_UNAVAILABLE");
				}
				let receipt: Record<string, unknown>;
				try {
					receipt = JSON.parse(result.stdout) as Record<string, unknown>;
				} catch {
					throw new PrivateProfileError("PROTECTION_UNAVAILABLE");
				}
				if (
					receipt.leaseId !== ref.leaseId ||
					receipt.scopeHash !== ref.scopeHash ||
					receipt.protectionKind !== "root-owned-file" ||
					!receipt.kernelProof ||
					typeof receipt.kernelProof !== "object"
				) {
					throw new PrivateProfileError("PROTECTION_UNAVAILABLE");
				}
				const saved = await privateProfileStore.lease(
					scope.projectId,
					ref.leaseId,
				);
				if (!saved) {
					throw new PrivateProfileError("LEASE_REVOKED");
				}
				saved.protection = receipt.kernelProof as Record<string, unknown>;
				saved.sourceHash = sourceHash;
				await privateProfileStore.saveLease(saved);
			},
			async prepareActor(record, command, options) {
				const ref = record.protectedLease;
				if (!ref) {
					throw new PrivateProfileError("LEASE_INVALID");
				}
				const lease = await service.assertExecution(ref.projectId, ref.leaseId);
				assertPrivateIdentifier(lease.leaseId);
				const env = Object.entries(options.env ?? {})
					.map(([key, value]) => {
						if (
							!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) ||
							[
								"HOME",
								"XDG_CONFIG_HOME",
								"XDG_DATA_HOME",
								"XDG_CACHE_HOME",
								"TMPDIR",
							].includes(key) ||
							value.includes("\0")
						) {
							throw new PrivateProfileError("LEASE_INVALID");
						}
						return shellQuote(`${key}=${value}`);
					})
					.join(" ");
				const workdir =
					options.cwd === undefined || options.cwd === runtime.workdir
						? `/var/lib/ploy/agent-state/${lease.leaseId}/workspace`
						: options.cwd;
				const actor = `cd -- ${shellQuote(workdir)} && ${command}`;
				return {
					command: `${node} ${shellQuote(`/run/ploy/controls/${lease.leaseId}.mjs`)} run ${shellQuote(lease.leaseId)} /usr/bin/env ${env} /bin/sh -c ${shellQuote(actor)}`,
					options: {
						cwd: runtime.workdir,
						env: {},
						timeoutMs: Math.min(
							options.timeoutMs ?? 30000,
							Math.max(1, lease.expiresAt - Date.now()),
						),
						onOutput: options.onOutput,
					},
				};
			},
		};
	return {
		service,
		operations,
		resolveLease,
		capability,
		runProof: <T>(projectId: string, run: () => Promise<T>) =>
			proofContext.run(projectId, run),
	};
}

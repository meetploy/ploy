import { createHash } from "node:crypto";

import { db, pool, sql, tables } from "@meetploy/db";
import {
	assertLeaseStopReceipt,
	assertPrivateIdentifier,
	PrivateProfileError,
	shellQuote,
	type SandboxManager,
	type SandboxRuntime,
	type SandboxStore,
	PROFILE_WATCHDOG_MARGIN_MS,
} from "@meetploy/sandbox-core";

import { PRIVATE_PROFILE_SOURCE_SHA256 } from "./private-profile-source.js";

import type { createPrivateProfileExecution } from "./private-profile-runtime.js";

interface ProofState {
	kind: string;
	phase: string;
	reason?: string;
	profileId?: string;
	leaseId: string;
	sandboxId: string;
	hardNotAfter: number;
	createRequest?: Record<string, unknown>;
	resumeRequest?: Record<string, unknown>;
	kernelProtection?: Record<string, unknown>;
	expiryObservation?: Record<string, unknown>;
	[key: string]: unknown;
}
type Execution = ReturnType<typeof createPrivateProfileExecution>;
function clipped(
	request: Record<string, unknown> | undefined,
	operation: string,
	notAfter: number,
): boolean {
	return Boolean(
		request &&
			request.operation === operation &&
			typeof request.requestedAt === "number" &&
			typeof request.ttlSeconds === "number" &&
			request.ttlSeconds >= 1 &&
			request.expiresAt === notAfter &&
			request.requestedAt + request.ttlSeconds * 1000 <= notAfter,
	);
}
export async function advancePrivateProfileProof(
	execution: Execution,
	runtime: SandboxRuntime,
	manager: SandboxManager,
	store: SandboxStore,
	scope: { organizationId: string; projectId: string },
	proofId: string,
) {
	assertPrivateIdentifier(proofId);
	if (runtime.name !== "boat") {
		throw new PrivateProfileError("PROTECTION_UNAVAILABLE");
	}
	const lock = await pool.connect();
	const key = JSON.stringify([
		"private-profile-proof",
		scope.projectId,
		proofId,
	]);
	let acquired = false;
	try {
		const result = await lock.query<{ locked: boolean }>(
			"select pg_try_advisory_lock(hashtextextended($1,0)) as locked",
			[key],
		);
		acquired = result.rows[0]?.locked;
		if (!acquired) {
			throw new PrivateProfileError("CONNECTION_BUSY");
		}
		const policy = await db.query.sandboxProjectPolicy.findFirst({
			where: {
				projectId: scope.projectId,
				organizationId: scope.organizationId,
			},
		});
		if (
			!policy?.templateSnapshotId ||
			policy.disabledAt ||
			policy.provider !== "boat"
		) {
			throw new PrivateProfileError("PROTECTION_UNAVAILABLE");
		}
		let row = await db.query.privateProfileProtectionEvidence.findFirst({
			where: { id: proofId },
		});
		if (
			row &&
			(row.projectId !== scope.projectId ||
				row.organizationId !== scope.organizationId ||
				row.sourceHash !== PRIVATE_PROFILE_SOURCE_SHA256 ||
				row.templateSnapshotId !== policy.templateSnapshotId)
		) {
			throw new PrivateProfileError("PROFILE_INVALID");
		}
		if (!row) {
			const createdAt = Date.now();
			const initial: ProofState = {
				kind: "hosted-proof-operation",
				phase: "pending",
				leaseId: proofId,
				sandboxId: "profile-proof-" + proofId,
				hardNotAfter: createdAt + 90000,
			};
			const rows = await db
				.insert(tables.privateProfileProtectionEvidence)
				.values({
					id: proofId,
					...scope,
					sourceHash: PRIVATE_PROFILE_SOURCE_SHA256,
					provider: "boat",
					templateSnapshotId: policy.templateSnapshotId,
					observations: initial,
				})
				.returning();
			row = rows[0];
		}
		if (!row) {
			throw new PrivateProfileError("PROTECTION_UNAVAILABLE");
		}
		let state = row.observations as ProofState;
		const ownerId = "ploy-platform-proof",
			connectionId = "proof-" + proofId;
		const connection = { ...scope, ownerId, connectionId };
		const sandboxScope = {
			...scope,
			bindingName: "",
			externalId: state.sandboxId,
		};
		const save = async () => {
			await db
				.update(tables.privateProfileProtectionEvidence)
				.set({ observations: { ...state } })
				.where(sql`${tables.privateProfileProtectionEvidence.id}=${proofId}`);
		};
		const view = () => ({
			proofId,
			phase: state.phase,
			available: state.kind === "hosted-kernel-and-absolute-expiry",
			reason: state.reason ?? "HOSTED_PROOF_IN_PROGRESS",
			sourceHash: PRIVATE_PROFILE_SOURCE_SHA256,
			leaseId: state.leaseId,
			sandboxId: state.sandboxId,
			hardNotAfter: state.hardNotAfter,
		});
		if (state.phase === "complete" || state.phase === "failed") {
			return view();
		}
		try {
			if (state.phase === "initializing" || state.phase === "transitioning") {
				throw new PrivateProfileError("PRIVATE_PROFILE_OPERATION_UNCERTAIN");
			}
			if (
				state.phase !== "cleanup" &&
				Date.now() > state.hardNotAfter + 15000
			) {
				throw new PrivateProfileError("LEASE_EXPIRED");
			}
			if (state.phase === "pending") {
				const profile = await execution.service.provision({
					...scope,
					ownerId,
					ownerIssuer: "ploy:platform-proof",
					ownerSubject: "dummy",
					tenantId: "ploy-platform-proof",
					connectionId,
					family: "kernel-proof",
					provider: "fixture",
					providerIssuer: "fixture:dummy",
					providerAccountHash: createHash("sha256")
						.update(proofId)
						.digest("hex"),
					version: 1,
					expiresAt: row.createdAt.getTime() + 180000,
					files: [
						{
							name: "auth.json",
							contentBase64: Buffer.from(
								JSON.stringify({ kind: "ploy-dummy-private-profile", proofId }),
							).toString("base64"),
						},
					],
				});
				state.profileId = profile.profileId;
				await save();
				const lease = await execution.service.reserve(
					scope.projectId,
					profile.profileId,
					{
						leaseId: state.leaseId,
						taskId: proofId,
						attemptId: proofId,
						epoch: 1,
						leaseEpoch: 1,
						sandboxId: state.sandboxId,
						expiresAt: state.hardNotAfter,
					},
				);
				state.hardNotAfter = lease.hardNotAfter;
				state.phase = "prepared";
				await save();
				return view();
			}
			if (state.phase === "prepared") {
				state.phase = "initializing";
				await save();
				const initialized = await execution.runProof(scope.projectId, () =>
					execution.service.launch(
						scope.projectId,
						state.leaseId,
						state.sandboxId,
					),
				);
				if (!initialized.protection) {
					throw new PrivateProfileError("PROTECTION_UNAVAILABLE");
				}
				const record = await store.find(sandboxScope);
				if (!record?.containerId) {
					throw new PrivateProfileError("PROTECTION_UNAVAILABLE");
				}
				const receipt = runtime.absoluteLeaseReceipt?.(record.id);
				state.createRequest = receipt ? { ...receipt } : undefined;
				state.kernelProtection = initialized.protection;
				if (!clipped(state.createRequest, "create", state.hardNotAfter)) {
					throw new PrivateProfileError("PROTECTION_UNAVAILABLE");
				}
				state.phase = "initialized";
				await save();
				return view();
			}
			if (state.phase === "initialized") {
				state.phase = "transitioning";
				await save();
				const command = "node -e 'setInterval(()=>{},1000)'";
				await manager.startProcess(sandboxScope, command, {
					processId: "create-expiry-proof",
				});
				let record = await store.find(sandboxScope);
				if (!record?.containerId) {
					throw new PrivateProfileError("PROTECTION_UNAVAILABLE");
				}
				const helper = `/usr/bin/sudo -n /usr/bin/env -i PATH=/usr/local/bin:/usr/bin:/bin node ${shellQuote(`/run/ploy/controls/${state.leaseId}.mjs`)}`;
				const probe = await runtime.exec(
					record.containerId,
					`${helper} probe ${shellQuote(state.leaseId)}`,
					{ timeoutMs: 10000 },
				);
				const observed = JSON.parse(probe.stdout) as {
					actorCount: number;
					watchdogAlive: boolean;
				};
				if (
					probe.exitCode !== 0 ||
					observed.actorCount < 1 ||
					!observed.watchdogAlive
				) {
					throw new PrivateProfileError("PROTECTION_UNAVAILABLE");
				}
				await runtime.stop(record.containerId);
				if (Date.now() + 5000 >= state.hardNotAfter) {
					throw new PrivateProfileError("LEASE_EXPIRED");
				}
				await manager.ensureRunning(sandboxScope, undefined);
				record = await store.find(sandboxScope);
				if (!record?.containerId) {
					throw new PrivateProfileError("PROTECTION_UNAVAILABLE");
				}
				const resumed = runtime.absoluteLeaseReceipt?.(record.id);
				state.resumeRequest = resumed ? { ...resumed } : undefined;
				if (!clipped(state.resumeRequest, "resume", state.hardNotAfter)) {
					throw new PrivateProfileError("PROTECTION_UNAVAILABLE");
				}
				await manager.startProcess(sandboxScope, command, {
					processId: "resume-expiry-proof",
				});
				const resumedProbe = await runtime.exec(
					record.containerId,
					`${helper} probe ${shellQuote(state.leaseId)}`,
					{ timeoutMs: 10000 },
				);
				const resumedObservation = JSON.parse(resumedProbe.stdout) as {
					actorCount: number;
					watchdogAlive: boolean;
				};
				if (
					resumedProbe.exitCode !== 0 ||
					resumedObservation.actorCount < 1 ||
					!resumedObservation.watchdogAlive ||
					Date.now() >= state.hardNotAfter - PROFILE_WATCHDOG_MARGIN_MS
				) {
					throw new PrivateProfileError("PROTECTION_UNAVAILABLE");
				}
				state.resumedActorObservation = {
					...resumedObservation,
					observedAt: Date.now(),
				};
				state.phase = "waiting";
				await save();
				return view();
			}
			if (state.phase === "waiting") {
				if (Date.now() < state.hardNotAfter - 25000) {
					return view();
				}
				const record = await store.find(sandboxScope);
				if (
					!record?.containerId ||
					(await runtime.state(record.containerId)) !== "running"
				) {
					throw new PrivateProfileError("PROTECTION_UNAVAILABLE");
				}
				const helper = `/usr/bin/sudo -n /usr/bin/env -i PATH=/usr/local/bin:/usr/bin:/bin node ${shellQuote(`/run/ploy/controls/${state.leaseId}.mjs`)}`;
				const result = await runtime.exec(
					record.containerId,
					`${helper} observe ${shellQuote(state.leaseId)}`,
					{ timeoutMs: 30000 },
				);
				const observed = JSON.parse(result.stdout) as {
					receipt: Parameters<typeof assertLeaseStopReceipt>[0];
					observedAt: number;
					actorCount: number;
					reason: string;
					watchdogDeadline: number;
				};
				assertLeaseStopReceipt(observed.receipt);
				if (
					result.exitCode !== 0 ||
					observed.actorCount !== 0 ||
					observed.receipt.leaseId !== state.leaseId ||
					observed.receipt.sandboxId !== state.sandboxId ||
					observed.reason !== "absolute-expiry" ||
					observed.watchdogDeadline !==
						state.hardNotAfter - PROFILE_WATCHDOG_MARGIN_MS ||
					observed.observedAt < observed.watchdogDeadline ||
					observed.observedAt > state.hardNotAfter
				) {
					throw new PrivateProfileError("PROTECTION_UNAVAILABLE");
				}
				state.expiryObservation = observed as unknown as Record<
					string,
					unknown
				>;
				state.phase = "provider-wait";
				await save();
				return view();
			}
			if (state.phase === "provider-wait") {
				const record = await store.find(sandboxScope);
				if (!record?.containerId) {
					throw new PrivateProfileError("PROTECTION_UNAVAILABLE");
				}
				const providerState = await runtime.inspectState?.(record.containerId);
				if (providerState === "running" || providerState === "transitioning") {
					if (Date.now() > state.hardNotAfter + 10000) {
						throw new PrivateProfileError("PROTECTION_UNAVAILABLE");
					}
					return view();
				}
				if (providerState !== "stopped" && providerState !== "missing") {
					throw new PrivateProfileError("PROTECTION_UNAVAILABLE");
				}
				state.providerStopObservation = {
					state: providerState,
					observedAt: Date.now(),
				};
				state.phase = "cleanup";
				state.reason = "REVOCATION_INCOMPLETE";
				await save();
			}
			if (state.phase === "cleanup") {
				let stopped: Awaited<ReturnType<typeof execution.service.stop>>;
				try {
					stopped = await execution.service.stop(
						scope.projectId,
						state.leaseId,
						state.sandboxId,
					);
				} catch (error) {
					if (
						error instanceof PrivateProfileError &&
						error.code === "REVOCATION_INCOMPLETE"
					) {
						state.reason = "REVOCATION_INCOMPLETE";
						await save();
						return view();
					}
					throw error;
				}
				if (!stopped.profileRemoved || !stopped.descendantsStopped) {
					throw new PrivateProfileError("REVOCATION_INCOMPLETE");
				}
				if (state.kernelProtection?.platformControlWriteDenied !== true) {
					throw new PrivateProfileError("PROTECTION_UNAVAILABLE");
				}
				state = {
					...state,
					platformControlWriteDenied: true,
					kind: "hosted-kernel-and-absolute-expiry",
					phase: "complete",
					reason: "HOSTED_PROOF_RECORDED",
					createTtlClipped: clipped(
						state.createRequest,
						"create",
						state.hardNotAfter,
					),
					resumeTtlClipped: clipped(
						state.resumeRequest,
						"resume",
						state.hardNotAfter,
					),
					rootWatchdogExpired: true,
					providerStopped: true,
					profileRemoved: true,
					nativePromptsSubmitted: 0,
					promptReplayTested: false,
					cleanupReceipt: stopped,
				};
				await save();
				return view();
			}
			throw new PrivateProfileError("PROTECTION_UNAVAILABLE");
		} catch (error) {
			let reason =
				error instanceof PrivateProfileError
					? error.code
					: "PRIVATE_PROFILE_OPERATION_UNCERTAIN";
			try {
				await execution.service.revoke(connection, 1);
			} catch {
				reason = "REVOCATION_INCOMPLETE";
			}
			state.phase = "failed";
			state.reason = reason;
			await save();
			return view();
		}
	} finally {
		let discard = false;
		if (acquired) {
			try {
				await lock.query("select pg_advisory_unlock(hashtextextended($1,0))", [
					key,
				]);
			} catch {
				discard = true;
			}
		}
		lock.release(discard);
	}
}

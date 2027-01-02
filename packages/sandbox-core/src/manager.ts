import { randomUUID } from "node:crypto";

import { BUILD_SANDBOX_PREFIX } from "@meetploy/shared";

import {
	isCreationAbandonable,
	reserveSandboxCreation,
} from "./creation-attempt.js";
import { DockerRuntime } from "./docker-runtime.js";
import { shellQuote } from "./docker.js";
import { ExecutionAuthorityError } from "./execution-authority.js";
import { PRIVATE_EXECUTION_SANDBOX_PREFIX } from "./execution-ledger.js";
import { DEFAULT_IMAGE } from "./image.js";
import { inspectSandbox } from "./inspection.js";
import {
	SandboxCreationPendingError,
	SandboxCreationRefusedError,
	SandboxGuardError,
	SandboxLaunchError,
} from "./launch-error.js";
import { defaultLogger, redactCredentials, type SandboxLogger } from "./log.js";
import {
	enqueueSandboxOutput,
	SANDBOX_OUTPUT_LIMIT,
	SandboxOutputBuffer,
} from "./output.js";
import { PrivateProfileError } from "./private-profile.js";
import {
	prepareProcessScript,
	ProcessStartError,
	validateProcessId,
} from "./process-start.js";
import { SandboxLaunchOptionsError } from "./routes.js";
import { StartCheck } from "./start-check.js";
import { stopRun } from "./stop-run.js";

import type { StoredExecutionLease } from "./private-profile-service.js";
import type {
	RuntimeExecStream,
	SandboxRuntime,
	RuntimeExecOptions,
	SandboxInspectionState,
} from "./runtime.js";
import type {
	ExecOptions,
	ExecResult,
	FileEntry,
	GitCheckoutOptions,
	ProcessOptions,
	SandboxCreationAttempt,
	SandboxCreationBinding,
	SandboxDeletion,
	SandboxDeletionState,
	SandboxGuard,
	SandboxInfo,
	SandboxInspection,
	SandboxInspectOptions,
	SandboxResourceRecord,
	SandboxStartCheck,
	SandboxLaunchOptions,
	SandboxLifecycleStatus,
	SandboxProcessInfo,
	SandboxScope,
	SandboxStopResult,
} from "@meetploy/shared";

/**
 * Hard cap on how long a single synchronous command (exec / execStream /
 * gitCheckout) may run, in milliseconds. Enforced uniformly across every
 * provider so a sandbox behaves identically regardless of backend — the hosted
 * "boat" provider caps synchronous commands at 10 minutes server-side, and
 * matching that here keeps the contract clear. Longer-running work should use
 * startProcess() (background), which is not bound by this limit on any provider.
 */
export const SANDBOX_MAX_EXEC_MS = 600_000;

/**
 * Longest wait for the provider in `resourceRecord()`. The worker binding allows
 * 5 s in all, so this leaves time for authorization and the way there and back.
 */
const RESOURCE_RECORD_TIMEOUT_MS = 4000;

/** Within the 30 s that platform callers wait for an answer. */
export const LIFECYCLE_WAIT_MS = 20_000;

const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
// Linux starts no program with a variable over 128 KiB, or with variables and
// arguments of about 2 MiB in total: every later command would fail.
const MAX_ENV_VAR_BYTES = 64 * 1024;
const MAX_ENV_TOTAL_BYTES = 512 * 1024;
const ENV_TOTAL_EXCEEDED = 78;

function envBytes(vars: Record<string, string>): number {
	return Object.entries(vars).reduce(
		(sum, [key, value]) => sum + Buffer.byteLength(key + value),
		0,
	);
}

function envTotalError(): SandboxLaunchOptionsError {
	return new SandboxLaunchOptionsError(
		`Environment variables exceed ${String(MAX_ENV_TOTAL_BYTES / 1024)} KiB in total; nothing was set. Put large values into a file`,
	);
}

/** Refuse variables of setEnvVars that no command could run with. */
function assertEnvVars(vars: Record<string, string>): void {
	for (const [key, value] of Object.entries(vars)) {
		if (!ENV_KEY.test(key)) {
			throw new SandboxLaunchOptionsError(
				`Invalid environment variable name: ${key}`,
			);
		}
		if (typeof value !== "string") {
			throw new SandboxLaunchOptionsError(
				`Environment variable ${key} must be a string`,
			);
		}
		if (envBytes({ [key]: value }) > MAX_ENV_VAR_BYTES) {
			throw new SandboxLaunchOptionsError(
				`Environment variable ${key} exceeds ${String(MAX_ENV_VAR_BYTES / 1024)} KiB; nothing was set. Put large values into a file`,
			);
		}
	}
	if (envBytes(vars) > MAX_ENV_TOTAL_BYTES) {
		throw envTotalError();
	}
}

/**
 * Git config for an HTTPS clone token, passed through the environment so it
 * authenticates the clone without being written to .git/config or appearing in
 * the command. URLs carrying credentials are refused: git would persist them.
 */
export function gitAuthEnv(
	repoUrl: string,
	token: string | undefined,
): Record<string, string> {
	let url: URL | undefined;
	try {
		url = new URL(repoUrl);
	} catch {
		url = undefined;
	}
	if (url && (url.username || url.password)) {
		throw new Error(
			"gitCheckout: don't put credentials in the repository URL; pass them with the `token` option",
		);
	}
	if (!token) {
		return {};
	}
	if (url?.protocol !== "https:") {
		throw new Error("gitCheckout: `token` requires an https:// repository URL");
	}
	const basic = btoa(`x-access-token:${token}`);
	return {
		GIT_CONFIG_COUNT: "1",
		GIT_CONFIG_KEY_0: `http.${url.origin}/.extraheader`,
		GIT_CONFIG_VALUE_0: `Authorization: basic ${basic}`,
		GIT_TERMINAL_PROMPT: "0",
	};
}

/** Exit code of the streamProcessLogs liveness check for a running process. */
const PROCESS_STILL_RUNNING = 42;

/** Persisted sandbox lifecycle record (DB-backed or in-memory). */
export interface SandboxRecord {
	/** Internal id used to name the container + volume. */
	id: string;
	externalId: string;
	containerId: string | null;
	status: SandboxLifecycleStatus;
	volumeName: string;
	image: string;
	launchPolicyKey?: string | null;
	protectedLease?: StoredExecutionLease | null;
	creationAttempt?: SandboxCreationAttempt | null;
	/** Why the record was retired without an explicit destroy. */
	destroyedReason?: string | null;
	/** Last time a command/file op ran; used to tell active from idle. */
	lastActiveAt: Date;
	/** Owning project/org, so the idle sweeper can take the lifecycle lock. */
	projectId?: string;
	organizationId?: string;
	/** Idle seconds before the sweeper suspends it (see `listIdle`). */
	sleepAfterS?: number;
	/** Never suspended by the idle sweeper. */
	keepAlive?: boolean;
}

/** Persistence + scoping abstraction; provided by the host (DB or memory). */
export interface SandboxStore {
	/**
	 * Serialize lifecycle changes across service instances when backed by a DB.
	 * Waits for another instance until `waitUntil` (default: LIFECYCLE_WAIT_MS from
	 * now), then throws without having called `run`.
	 */
	withLifecycleLock?: <T>(
		scope: SandboxScope,
		run: () => Promise<T>,
		options?: { waitUntil?: number },
	) => Promise<T>;
	find: (scope: SandboxScope) => Promise<SandboxRecord | null>;
	create: (
		scope: SandboxScope,
		init: {
			image: string;
			volumeName: string;
			sleepAfterS: number;
			keepAlive: boolean;
		},
	) => Promise<SandboxRecord>;
	update: (id: string, patch: Partial<SandboxRecord>) => Promise<SandboxRecord>;
	touch: (id: string) => Promise<void>;
	/**
	 * Single-statement changes that tell a stop and a command apart when they come
	 * at the same moment. A store without them does not offer `stop()` to workers.
	 */
	runs?: {
		/** Like `touch`, but only while the status is "running"; false if it is not. */
		touch: (id: string) => Promise<boolean>;
		/**
		 * Change the status only if it still is `from` and the last use still is
		 * `lastActiveAt`; false if not. Does not count as a use.
		 */
		moveStatus: (
			id: string,
			from: SandboxLifecycleStatus,
			to: SandboxLifecycleStatus,
			only?: { lastActiveAt: Date },
		) => Promise<boolean>;
	};
	/**
	 * Return running sandboxes whose idle time has exceeded their per-sandbox
	 * `sleepAfterS` (and that are not `keepAlive`), and those a suspend or a
	 * launch left in "provisioning" with a known machine. Optional: stores that omit it
	 * (e.g. the emulator) never auto-suspend. Used by the idle sweeper.
	 */
	listIdle?: () => Promise<SandboxRecord[]>;
	/**
	 * Return all known sandbox records (for dashboards/insights). Optional;
	 * stores that omit it report an empty list from SandboxManager.list().
	 */
	list?: () => Promise<SandboxRecord[]>;
}

/** A sandbox plus live runtime info, for listing in dashboards. */
export interface SandboxListItem {
	id: string;
	externalId: string;
	status: SandboxLifecycleStatus;
	image: string;
	containerId: string | null;
	/** Number of active in-memory sessions for this sandbox. */
	sessionCount: number;
	/** ISO timestamp of the last command/file op. */
	lastActiveAt: string;
	/** True iff a container command is in flight right now (not a guess). */
	active: boolean;
}

/** Container env + network settings produced per launch (AI, isolation, …). */
export interface LaunchPreparation {
	env: Record<string, string>;
	/** Launch variables kept in a private file rather than provider metadata. */
	privateEnv?: Record<string, string>;
	/** Private launch keys that must replace provider command-shell defaults. */
	privateEnvOverrides?: readonly string[];
	/**
	 * Short-lived credentials (e.g. the AI token). Kept out of the instance's
	 * launch env, which a hosted provider stores: written to the runtime's
	 * secret env file instead, which every command sources and the control plane
	 * rewrites before the values expire (see writeSecretEnv).
	 */
	secretEnv?: Record<string, string>;
	network?: string;
	harden?: boolean;
}

export interface SandboxManagerOptions {
	store: SandboxStore;
	protectedOperations?: {
		cleanup: (
			scope: SandboxScope,
			record: SandboxRecord,
			action: "stop" | "destroy",
		) => Promise<void>;
		initialize: (scope: SandboxScope, record: SandboxRecord) => Promise<void>;
		prepareActor: (
			record: SandboxRecord,
			command: string,
			options: RuntimeExecOptions,
		) => Promise<{ command: string; options: RuntimeExecOptions }>;
	};
	/** Build the container env + network settings for a launch. */
	prepareLaunch: (
		scope: SandboxScope,
		launch: SandboxLaunchOptions | undefined,
	) => Promise<LaunchPreparation>;
	/** Execution backend. Defaults to Docker (DockerRuntime). */
	runtime?: SandboxRuntime;
	defaultImage?: string;
	defaultSleepAfterS?: number;
	/**
	 * Recreate a still-running container once it has been running longer than
	 * this. Recreating routes through the launch path, so the sandbox picks up a
	 * refreshed image and a clean container while its volume (filesystem) is
	 * preserved. Only applies when the sandbox is idle (no command in flight).
	 * Omit/0 to never recreate by age (the control-plane default).
	 */
	maxContainerAgeMs?: number;
	logger?: SandboxLogger;
	/** Stream container command output to stderr live (useful under `ploy dev`). */
	logExec?: boolean;
	/** Apply operator-owned launch policy before every launch or reuse. */
	resolveLaunch?: (
		scope: SandboxScope,
		launch: SandboxLaunchOptions | undefined,
		existing: SandboxRecord | null,
	) =>
		| SandboxLaunchOptions
		| undefined
		| Promise<SandboxLaunchOptions | undefined>;
	/** Platform provisioning attempts only; healthy reuse and user commands are excluded. */
	recordPlatformOperation?: (
		kind: "sandbox_create" | "sandbox_restore",
		outcome: "success" | "failure",
	) => void;
}

interface SessionState {
	externalId: string;
	cwd?: string;
	env: Record<string, string>;
}

function lifecycleKey(scope: SandboxScope): string {
	return JSON.stringify([scope.projectId, scope.externalId]);
}

/**
 * Docker-backed sandbox manager. The persistence/scoping is delegated to a
 * SandboxStore so the same logic powers the DB-backed control plane and the
 * in-memory emulator.
 */
export class SandboxManager {
	private readonly store: SandboxStore;
	private readonly prepareLaunch: SandboxManagerOptions["prepareLaunch"];
	private readonly runtime: SandboxRuntime;
	private readonly defaultImage: string;
	private readonly defaultSleepAfterS: number;
	private readonly maxContainerAgeMs: number;
	private readonly logger: SandboxLogger;
	private readonly logExec: boolean;

	// Values of setEnvVars count as they are in the machine, where every instance
	// reads them. This copy only fills a new machine, e.g. a recreated container.
	private readonly runtimeEnv = new Map<string, Record<string, string>>();
	// In memory only: another instance answers "Unknown sandbox session".
	private readonly sessions = new Map<string, SessionState>();
	// Count of container operations (exec/stream/file ops) currently in flight,
	// keyed by sandbox id. A sandbox is "active" iff this is > 0 — a precise
	// command-in-flight signal, not a recency guess. Also gates idle-suspend.
	private readonly inFlight = new Map<string, number>();
	private readonly lifecycleLocks = new Map<string, Promise<unknown>>();
	private readonly startCheck: StartCheck;

	constructor(options: SandboxManagerOptions) {
		this.resolveLaunch = options.resolveLaunch;
		this.store = options.store;
		this.recordPlatformOperation = options.recordPlatformOperation;
		this.prepareLaunch = options.prepareLaunch;
		this.runtime =
			options.runtime ?? new DockerRuntime({ logger: options.logger });
		this.defaultImage = options.defaultImage ?? DEFAULT_IMAGE;
		this.defaultSleepAfterS = options.defaultSleepAfterS ?? 600;
		this.maxContainerAgeMs = options.maxContainerAgeMs ?? 0;
		this.logger = options.logger ?? defaultLogger;
		this.logExec = options.logExec ?? false;
		this.startCheck = new StartCheck(this.runtime, this.logger);
		this.protectedOperations = options.protectedOperations;
	}

	/**
	 * When exec logging is on, announce a command and return a live-output sink
	 * that writes container stdout/stderr to this process's stderr.
	 */
	private execSink(
		externalId: string,
		command: string,
	): ((chunk: string) => void) | undefined {
		if (!this.logExec) {
			return undefined;
		}
		process.stderr.write(`[sandbox ${externalId}] $ ${command}\n`);
		const output = new SandboxOutputBuffer();
		return (chunk) => {
			const accepted = output.append(chunk);
			if (accepted) {
				process.stderr.write(accepted);
			}
		};
	}

	private volumeName(id: string): string {
		return `ploy-sbx-vol-${id}`;
	}

	/**
	 * Resolve a sandbox by scope, launching or resuming the container as needed.
	 * Launches are serialized per scope so two concurrent first-uses of the same
	 * id don't both race the create (which would 500 on the unique index) or
	 * both run a container with the same name. Every command and file operation
	 * passes through here, so a healthy running sandbox is reused without the
	 * lifecycle lock; anything else takes the lock and re-checks under it.
	 *
	 * This is the one place a caller's launch options (including a worker's
	 * `ttlSeconds`) reach a launch or resume. `launch` is deliberately a
	 * required parameter: every action that can wake the sandbox has to forward
	 * its caller's options (or pass `undefined` explicitly), so a new action
	 * cannot silently drop the TTL. A sandbox that is already running is reused
	 * as is; its lifetime is never changed here.
	 */
	async ensureRunning(
		scope: SandboxScope,
		launch: SandboxLaunchOptions | undefined,
	): Promise<SandboxRecord> {
		const running = await this.reuseRunning(scope, launch);
		if (running) {
			return running;
		}
		if (launch?.requireRunning) {
			throw new SandboxGuardError("not_running");
		}
		return await this.withLifecycleLock(scope, () =>
			this.doEnsureRunning(scope, launch),
		);
	}

	private async reuseRunning(
		scope: SandboxScope,
		launch: SandboxLaunchOptions | undefined,
	): Promise<SandboxRecord | null> {
		assertGenericExecutionScope(scope);
		if (this.lifecycleLocks.has(lifecycleKey(scope))) {
			return null;
		}
		const existing = await this.store.find(scope);
		if (
			existing?.status !== "running" ||
			!existing.containerId ||
			existing.creationAttempt?.allocatedHandle === null
		) {
			return null;
		}
		if (this.resolveLaunch) {
			await this.resolveLaunch(scope, launch, existing);
		}
		if (
			(await this.runtime.state(existing.containerId)) !== "running" ||
			((await this.isStale(existing.containerId)) && !this.isBusy(existing.id))
		) {
			return null;
		}
		if (this.store.runs) {
			// False: it is being stopped. Under the lock it is resumed.
			return (await this.store.runs.touch(existing.id)) ? existing : null;
		}
		await this.store.touch(existing.id);
		return existing;
	}

	private async withLifecycleLock<T>(
		scope: SandboxScope,
		task: () => Promise<T>,
		options?: { wait?: boolean },
	): Promise<T> {
		assertGenericExecutionScope(scope);
		// One deadline per caller, set before the queue: behind callers that wait
		// for another instance, each would otherwise wait the full time again. Work
		// of this instance is waited for until it ends.
		const waitUntil =
			options?.wait === false ? 0 : Date.now() + LIFECYCLE_WAIT_MS;
		const key = lifecycleKey(scope);
		let prior = this.lifecycleLocks.get(key);
		while (prior) {
			await prior.catch(() => undefined);
			prior = this.lifecycleLocks.get(key);
		}
		const run = this.store.withLifecycleLock
			? this.store.withLifecycleLock(scope, task, { waitUntil })
			: task();
		this.lifecycleLocks.set(key, run);
		try {
			return await run;
		} finally {
			if (this.lifecycleLocks.get(key) === run) {
				this.lifecycleLocks.delete(key);
			}
		}
	}

	/**
	 * Gives up on a build machine whose creation was never answered and can no
	 * longer be repeated; otherwise it would block its branch for good. Only
	 * builds: such a machine never held anything worth keeping.
	 */
	private async settleExpiredCreation(
		scope: SandboxScope,
		record: SandboxRecord | null,
	): Promise<SandboxRecord | null> {
		const attempt = record?.creationAttempt;
		if (
			!record ||
			!attempt ||
			record.status === "destroyed" ||
			!scope.externalId.startsWith(BUILD_SANDBOX_PREFIX) ||
			attempt.provider !== this.runtime.name ||
			!isCreationAbandonable(attempt)
		) {
			return record;
		}
		if (attempt.named) {
			if (!this.runtime.abandonCreation) {
				return record;
			}
			await this.runtime.abandonCreation(
				record.id,
				new Date(attempt.createdAt),
			);
		}
		this.logger.warn("Abandoned an unanswered build sandbox creation", {
			sandboxId: record.id,
			projectId: scope.projectId,
			ageMs: Date.now() - attempt.createdAt,
		});
		return await this.store.update(record.id, { creationAttempt: null });
	}

	private async doEnsureRunning(
		scope: SandboxScope,
		launch?: SandboxLaunchOptions,
	): Promise<SandboxRecord> {
		const found = await this.store.find(scope);
		if (launch?.resumeOnly) {
			if (!this.runtime.enforcesResumeOnly) {
				throw new SandboxGuardError("guard_unsupported");
			}
			if (
				!found?.containerId ||
				found.status === "destroyed" ||
				found.creationAttempt?.allocatedHandle === null
			) {
				throw new SandboxGuardError("not_resumable");
			}
		}
		const existing = await this.settleExpiredCreation(scope, found);
		if (existing?.status === "destroyed") {
			// Perhaps by another instance: a new machine starts without old values.
			this.runtimeEnv.delete(existing.id);
		}
		// Retrying a previously persisted provisioning record is recovery too.
		const kind =
			existing && existing.status !== "destroyed"
				? "sandbox_restore"
				: "sandbox_create";
		try {
			if (this.resolveLaunch) {
				launch = await this.resolveLaunch(scope, launch, existing);
			}
			const image = launch?.image ?? existing?.image ?? this.defaultImage;
			const pendingCreation = Boolean(
				existing?.creationAttempt &&
					existing.creationAttempt.allocatedHandle === null,
			);
			let initializingHandle: string | null = null;
			if (
				!pendingCreation &&
				existing &&
				existing.status !== "destroyed" &&
				existing.containerId
			) {
				const state = await this.runtime.state(existing.containerId);
				if (state === "running") {
					if (existing.status !== "running") {
						initializingHandle = existing.containerId;
					} else if (
						!(await this.isStale(existing.containerId)) ||
						this.isBusy(existing.id)
					) {
						await this.store.touch(existing.id);
						return existing;
					} else {
						this.logger.info("Recreating aged sandbox container", {
							sandboxId: existing.id,
							externalId: existing.externalId,
						});
					}
				}
			}
			const prep = await this.prepareLaunch(scope, launch);
			let record: SandboxRecord;
			if (existing && launch?.resumeOnly) {
				// If its machine is gone, the record stays as it is.
				record = existing;
			} else if (existing) {
				const volumeName =
					existing.volumeName && existing.volumeName !== "pending"
						? existing.volumeName
						: this.volumeName(existing.id);
				record = await this.store.update(existing.id, {
					status: "provisioning",
					image,
					volumeName,
					...idleSettings(launch),
				});
			} else {
				record = await this.store.create(scope, {
					image,
					volumeName: "pending",
					sleepAfterS: launch?.sleepAfterS ?? this.defaultSleepAfterS,
					keepAlive: launch?.keepAlive ?? false,
				});
				record = await this.store.update(record.id, {
					volumeName: this.volumeName(record.id),
				});
			}
			let receiptPersisted = false;
			const persistReceipt = async (handle: string): Promise<void> => {
				if (receiptPersisted && record.containerId !== handle) {
					throw new Error("Provider returned conflicting allocation receipts");
				}
				const context = {
					sandboxId: record.id,
					projectId: scope.projectId,
					containerId: handle,
					provider: this.runtime.name,
				};
				const creationAttempt = record.creationAttempt
					? { ...record.creationAttempt, allocatedHandle: handle }
					: null;
				this.logger.info("Sandbox provider handle acquired", context);
				try {
					record = await this.store.update(record.id, {
						containerId: handle,
						status: "provisioning",
						image,
						launchPolicyKey: launch?.launchPolicyKey ?? null,
						creationAttempt,
						...idleSettings(launch),
					});
					receiptPersisted = true;
				} catch (cause) {
					if (handle !== existing?.containerId) {
						try {
							const current = await this.store.find(scope);
							if (
								current?.id === record.id &&
								current.status === "provisioning" &&
								(current.containerId === null ||
									current.containerId === existing?.containerId)
							) {
								await this.runtime.stop(handle);
								await this.store.update(record.id, {
									containerId: handle,
									status: "sleeping",
									image,
									launchPolicyKey: launch?.launchPolicyKey ?? null,
									creationAttempt,
								});
							}
						} catch {
							this.logger.error(
								"Sandbox receipt requires operator reconciliation",
								{ ...context, phase: "receipt" },
							);
						}
					}
					throw new SandboxLaunchError(cause, { ...context, phase: "receipt" });
				}
			};
			const reserveCreation = async (
				requestHash: string,
				binding: SandboxCreationBinding = {
					snapshotId: launch?.templateSnapshotId ?? null,
					profile: launch?.capabilityProfile ?? null,
				},
			): Promise<string> => {
				try {
					const attempt = reserveSandboxCreation(
						record.creationAttempt,
						requestHash,
						this.runtime.name,
						binding,
						launch?.launchPolicyKey ?? null,
					);
					if (record.creationAttempt !== attempt) {
						record = await this.store.update(record.id, {
							creationAttempt: this.runtime.abandonCreation
								? { ...attempt, named: true }
								: attempt,
							status: "provisioning",
						});
					}
					return attempt.key;
				} catch (cause) {
					throw new SandboxLaunchError(cause, {
						sandboxId: record.id,
						projectId: scope.projectId,
						containerId: null,
						provider: this.runtime.name,
						phase: "creation",
					});
				}
			};
			let containerId: string;
			try {
				containerId =
					initializingHandle ??
					(await this.runtime.launch({
						id: record.id,
						projectId: scope.projectId,
						image,
						volumeName: record.volumeName,
						env: prep.env,
						network: prep.network,
						harden: prep.harden || launch?.capabilityProfile !== undefined,
						capabilityProfile: launch?.capabilityProfile,
						previousHandle: existing?.containerId ?? null,
						creationPending: pendingCreation,
						creationUnnamed:
							pendingCreation && !existing?.creationAttempt?.named,
						reserveCreation,
						onAllocated: persistReceipt,
						template: launch?.template,
						templateSnapshotId: launch?.templateSnapshotId,
						machineType: launch?.machineType,
						requireMachineType:
							launch?.machineType !== undefined &&
							!scope.externalId.startsWith(BUILD_SANDBOX_PREFIX),
						resumeOnly: launch?.resumeOnly,
						ttlSeconds: launch?.ttlSeconds,
						absoluteExpiresAt: record.protectedLease?.expiresAt,
						resources: launch?.resources,
					}));
			} catch (cause) {
				if (cause instanceof SandboxLaunchError) {
					throw cause;
				}
				// Refusing a repeated create says nothing about the first one.
				if (cause instanceof SandboxCreationRefusedError && !pendingCreation) {
					record = await this.store.update(record.id, {
						creationAttempt: null,
					});
				}
				throw new SandboxLaunchError(cause, {
					sandboxId: record.id,
					projectId: scope.projectId,
					containerId:
						record.creationAttempt?.allocatedHandle ??
						existing?.containerId ??
						null,
					provider: this.runtime.name,
					phase: "creation",
				});
			}
			if (!receiptPersisted) {
				await persistReceipt(containerId);
			} else if (record.containerId !== containerId) {
				throw new Error(
					"Provider allocation identity changed after durable receipt",
				);
			}

			const context = {
				sandboxId: record.id,
				projectId: scope.projectId,
				containerId,
				provider: this.runtime.name,
			};
			let phase: "environment" | "readiness" = "environment";
			try {
				await this.writeLaunchEnv(containerId, prep);
				await this.writeRuntimeEnv(
					containerId,
					this.runtimeEnv.get(record.id) ?? {},
					{ ifNone: true },
				);
				if (record.protectedLease) {
					if (!this.protectedOperations) {
						throw new PrivateProfileError("PROTECTION_UNAVAILABLE");
					}
					await this.protectedOperations.initialize(scope, record);
				}

				phase = "readiness";
				record = await this.store.update(record.id, {
					containerId,
					status: "running",
					image,
					launchPolicyKey: launch?.launchPolicyKey ?? null,
				});
			} catch (cause) {
				throw new SandboxLaunchError(cause, { ...context, phase });
			}
			this.logger.info("Sandbox launched", {
				sandboxId: record.id,
				externalId: existing?.externalId ?? scope.externalId,
				projectId: scope.projectId,
			});
			this.recordProvisioningOutcome(kind, "success");
			return record;
		} catch (error) {
			this.recordProvisioningOutcome(kind, "failure");
			throw error;
		}
	}

	/**
	 * True when a running container has exceeded maxContainerAgeMs and should be
	 * recreated. Disabled (always false) when maxContainerAgeMs is 0/unset, or
	 * when the container's start time can't be read.
	 */
	private async isStale(containerId: string): Promise<boolean> {
		if (this.maxContainerAgeMs <= 0) {
			return false;
		}
		const startedAt = await this.runtime.startedAt(containerId);
		if (!startedAt) {
			return false;
		}
		return Date.now() - startedAt.getTime() > this.maxContainerAgeMs;
	}

	/**
	 * Whether this manager's runtime enforces a per-launch absolute TTL
	 * (`launch.ttlSeconds`); advertised to workers as `launchTtlSeconds`.
	 */
	get launchTtlSeconds(): boolean {
		return this.runtime.enforcesLaunchTtl === true;
	}

	/**
	 * Whether this manager's runtime applies a per-launch machine size
	 * (`launch.machineType`); workers see it as `launchMachineType`.
	 */
	get launchMachineType(): boolean {
		return this.runtime.appliesLaunchMachineType === true;
	}

	/** The operator guards this manager and its runtime honor. */
	get guards(): SandboxGuard[] {
		return [
			"require-running",
			...(this.runtime.enforcesResumeOnly ? (["resume-only"] as const) : []),
			...(this.runtime.confirmsErasure ? (["confirm-erasure"] as const) : []),
		];
	}

	/** Whether the provider could start a sandbox now; see {@link StartCheck}. */
	async canStart(): Promise<SandboxStartCheck> {
		return await this.startCheck.ask();
	}

	/**
	 * What the provider recorded about the sandbox's machine, `{}` if nothing is
	 * known. Callers ask right before `destroy`, so it must not be in the way: no
	 * lifecycle lock, no write, and the idle time does not move.
	 */
	async resourceRecord(scope: SandboxScope): Promise<SandboxResourceRecord> {
		assertGenericExecutionScope(scope);
		const record = await this.store.find(scope);
		if (
			!record?.containerId ||
			record.status === "destroyed" ||
			record.protectedLease ||
			!this.runtime.resourceRecord
		) {
			return {};
		}
		const controller = new AbortController();
		const timer = setTimeout(() => {
			controller.abort(new DOMException("No answer in time", "TimeoutError"));
		}, RESOURCE_RECORD_TIMEOUT_MS);
		try {
			return await this.runtime.resourceRecord(
				record.containerId,
				controller.signal,
			);
		} finally {
			clearTimeout(timer);
		}
	}

	async launch(
		scope: SandboxScope,
		launch?: SandboxLaunchOptions,
	): Promise<SandboxInfo> {
		const record = await this.ensureRunning(scope, launch);
		return {
			id: record.id,
			externalId: record.externalId,
			status: record.status,
		};
	}

	async info(scope: SandboxScope): Promise<SandboxInfo | null> {
		assertGenericExecutionScope(scope);
		const existing = await this.store.find(scope);
		if (!existing) {
			return null;
		}
		return {
			id: existing.id,
			externalId: existing.externalId,
			status: existing.status,
		};
	}

	/**
	 * List all known sandboxes with live session counts. Returns an empty list
	 * when the store does not implement `list` (so callers can use it freely).
	 */
	async list(): Promise<SandboxListItem[]> {
		if (!this.store.list) {
			return [];
		}
		const records = await this.store.list();
		return records
			.filter(
				(record) =>
					!record.externalId.startsWith(PRIVATE_EXECUTION_SANDBOX_PREFIX),
			)
			.map((record) => ({
				id: record.id,
				externalId: record.externalId,
				status: record.status,
				image: record.image,
				containerId: record.containerId,
				sessionCount: this.countSessions(record.externalId),
				lastActiveAt: record.lastActiveAt.toISOString(),
				active: this.isBusy(record.id),
			}));
	}

	private countSessions(externalId: string): number {
		let count = 0;
		for (const session of this.sessions.values()) {
			if (session.externalId === externalId) {
				count += 1;
			}
		}
		return count;
	}

	// --- In-flight operation tracking (active = command in flight). ---

	private beginOp(id: string): void {
		this.inFlight.set(id, (this.inFlight.get(id) ?? 0) + 1);
	}

	private endOp(id: string): void {
		const next = (this.inFlight.get(id) ?? 0) - 1;
		if (next > 0) {
			this.inFlight.set(id, next);
		} else {
			this.inFlight.delete(id);
		}
	}

	/** True while at least one container operation is running for this sandbox. */
	isBusy(id: string): boolean {
		return (this.inFlight.get(id) ?? 0) > 0;
	}

	/** Subset of the given sandbox ids that currently have a command in flight. */
	activeIds(candidateIds: string[]): string[] {
		return candidateIds.filter((id) => this.isBusy(id));
	}

	/** Run a container operation, counting it as in-flight for the duration. */
	private async withInFlight<T>(id: string, fn: () => Promise<T>): Promise<T> {
		this.beginOp(id);
		try {
			return await fn();
		} finally {
			this.endOp(id);
		}
	}

	// --- Sessions: persistent { cwd, env } applied across exec/file calls. ---

	private sessionKey(scope: SandboxScope, sessionId: string): string {
		return `${scope.projectId}:${scope.externalId}:${sessionId}`;
	}

	private getSession(
		scope: SandboxScope,
		sessionId: string | undefined,
	): SessionState | undefined {
		if (!sessionId) {
			return undefined;
		}
		const session = this.sessions.get(this.sessionKey(scope, sessionId));
		// Sessions live in memory; after a control-plane restart they're gone.
		// Fail rather than silently running with the default cwd and env.
		if (!session) {
			throw new Error(`Unknown sandbox session: ${sessionId}`);
		}
		return session;
	}

	/**
	 * Write the secret env file (see LaunchPreparation.secretEnv). Each value is
	 * applied only when the command doesn't already set that variable, so
	 * per-command env still wins. Called at launch and by the control plane to
	 * refresh short-lived credentials in a running sandbox.
	 */
	async writeSecretEnv(
		containerId: string,
		env: Record<string, string>,
	): Promise<void> {
		await this.writeEnvFile(containerId, this.runtime.secretEnvFile, env);
	}

	private get launchEnvFile(): string {
		return `${this.runtime.secretEnvFile}.launch`;
	}

	private get runtimeEnvDir(): string {
		return `${this.runtime.secretEnvFile}.vars`;
	}

	/**
	 * Put variables into the machine, one file each, replaced in one step: calls
	 * on two instances never undo each other's other variables. The values travel
	 * in a private script, since a provider may keep the text of commands.
	 * `ifNone` leaves a machine alone that has variables already.
	 */
	private async writeRuntimeEnv(
		containerId: string,
		vars: Record<string, string>,
		options?: { ifNone: boolean },
	): Promise<void> {
		const nonce = randomUUID();
		const lines = Object.entries(vars).map(([key, value]) => {
			// A variable the command sets itself wins, see withSecretEnv.
			const line = `case " $__ploy_set " in *" ${key} "*) ;; *) export ${key}=${shellQuote(value)} ;; esac`;
			return `printf '%s\\n' ${shellQuote(line)} > "$d/.${key}.${nonce}" && mv -f "$d/.${key}.${nonce}" "$d/${key}" || exit 1`;
		});
		if (lines.length === 0) {
			return;
		}
		const script = `${this.runtimeEnvDir}-${nonce}`;
		await this.runtime.writeFile(
			containerId,
			script,
			[
				"umask 077",
				`d=${shellQuote(this.runtimeEnvDir)}`,
				...(options?.ifNone ? ['[ ! -d "$d" ] || exit 0'] : []),
				'mkdir -p "$d" || exit 1',
				`new=${shellQuote(Object.keys(vars).join(" "))} size=${String(envBytes(vars))}`,
				`for f in "$d"/*; do case " $new " in *" \${f##*/} "*) continue ;; esac; [ -f "$f" ] && size=$((size + $(wc -c < "$f"))); done`,
				`[ "$size" -le ${String(MAX_ENV_TOTAL_BYTES)} ] || exit ${String(ENV_TOTAL_EXCEEDED)}`,
				...lines,
				"",
			].join("\n"),
		);
		const file = shellQuote(script);
		const result = await this.runtime.exec(
			containerId,
			`sh ${file}; code=$?; rm -f ${file}; exit $code`,
		);
		if (result.exitCode === ENV_TOTAL_EXCEEDED) {
			throw envTotalError();
		}
		if (result.exitCode !== 0) {
			throw new Error("Could not store the sandbox environment variables");
		}
	}

	private async writeEnvFile(
		containerId: string,
		path: string,
		env: Record<string, string>,
		overrideKeys: readonly string[] = [],
	): Promise<void> {
		const lines = Object.entries(env).map(([key, value]) => {
			if (!ENV_KEY.test(key)) {
				throw new Error(`Invalid environment variable name: ${key}`);
			}
			const assignment = `export ${key}=${shellQuote(value)}`;
			return overrideKeys.includes(key)
				? assignment
				: `[ -n "\${${key}+x}" ] || ${assignment}`;
		});
		await this.runtime.writeFile(containerId, path, `${lines.join("\n")}\n`);
	}

	/**
	 * Prefix that loads the variables of setEnvVars, then the secret and launch env
	 * files, which fill in only what is not set yet. `env` is what the command is
	 * run with; its names go along so that it wins over setEnvVars.
	 */
	private withSecretEnv(
		command: string,
		env: Record<string, string> = {},
	): string {
		const vars = `__ploy_set=${shellQuote(Object.keys(env).join(" "))}; for __ploy_file in ${shellQuote(this.runtimeEnvDir)}/*; do [ -f "$__ploy_file" ] && . "$__ploy_file"; done;`;
		const prefix = [this.runtime.secretEnvFile, this.launchEnvFile]
			.map((path) => {
				const file = shellQuote(path);
				return `[ -f ${file} ] && . ${file};`;
			})
			.join(" ");
		return `${vars} ${prefix} ${command}`;
	}

	private resolveEnv(
		session: SessionState | undefined,
		extra?: Record<string, string>,
	): Record<string, string> {
		return {
			...(session?.env ?? {}),
			...(extra ?? {}),
		};
	}

	private resolveCwd(
		session: SessionState | undefined,
		optionCwd?: string,
	): string {
		return optionCwd ?? session?.cwd ?? this.runtime.workdir;
	}

	/**
	 * Clamp a requested command timeout to the platform max, defaulting to it when
	 * unset. Applied to every synchronous command so no single command can outrun
	 * SANDBOX_MAX_EXEC_MS on any provider.
	 */
	private resolveExecTimeoutMs(requested?: number): number {
		if (requested && requested > 0) {
			return Math.min(requested, SANDBOX_MAX_EXEC_MS);
		}
		return SANDBOX_MAX_EXEC_MS;
	}

	private resolvePath(session: SessionState | undefined, path: string): string {
		if (path.startsWith("/")) {
			return path;
		}
		const cwd = session?.cwd ?? this.runtime.workdir;
		return cwd.endsWith("/") ? `${cwd}${path}` : `${cwd}/${path}`;
	}

	async createSession(
		scope: SandboxScope,
		options?: { cwd?: string; env?: Record<string, string> },
		launch?: SandboxLaunchOptions,
	): Promise<{ sessionId: string }> {
		await this.ensureRunning(scope, launch);
		const sessionId = randomUUID();
		this.sessions.set(this.sessionKey(scope, sessionId), {
			externalId: scope.externalId,
			cwd: options?.cwd,
			env: { ...(options?.env ?? {}) },
		});
		return { sessionId };
	}

	async exec(
		scope: SandboxScope,
		command: string,
		options?: ExecOptions,
		launch?: SandboxLaunchOptions,
		sessionId?: string,
	): Promise<ExecResult> {
		const record = await this.ensureRunning(scope, launch);
		if (!record.containerId) {
			throw new Error("Sandbox container not available");
		}
		const session = this.getSession(scope, sessionId);
		const sink = this.execSink(record.externalId, command);
		const containerId = record.containerId;
		const actor = await this.actorCommand(record, command, {
			cwd: this.resolveCwd(session, options?.cwd),
			env: this.resolveEnv(session, options?.env),
			onOutput: sink ? (chunk) => sink(chunk) : undefined,
			timeoutMs: this.resolveExecTimeoutMs(options?.timeoutMs),
		});
		const result = await this.withInFlight(record.id, () =>
			this.runtime.exec(containerId, actor.command, actor.options),
		);
		await this.store.touch(record.id);
		return {
			stdout: result.stdout,
			stderr: result.stderr,
			exitCode: result.exitCode,
			success: result.exitCode === 0,
			...(result.truncated ? { truncated: true } : {}),
		};
	}

	async execStream(
		scope: SandboxScope,
		command: string,
		options?: ExecOptions,
		launch?: SandboxLaunchOptions,
		sessionId?: string,
	): Promise<ReadableStream<Uint8Array>> {
		const record = await this.ensureRunning(scope, launch);
		if (!record.containerId) {
			throw new Error("Sandbox container not available");
		}
		const session = this.getSession(scope, sessionId);
		const timeoutMs = this.resolveExecTimeoutMs(options?.timeoutMs);
		const actor = await this.actorCommand(record, command, {
			cwd: this.resolveCwd(session, options?.cwd),
			env: this.resolveEnv(session, options?.env),
			timeoutMs,
		});
		const stream = this.runtime.execStream(
			record.containerId,
			actor.command,
			actor.options,
		);
		await this.store.touch(record.id);
		const sink = this.execSink(record.externalId, command);

		// The command stays in flight for the whole stream lifetime, so the idle
		// sweeper won't suspend the sandbox mid-run and the UI shows it active.
		this.beginOp(record.id);
		let settled = false;
		// Honor the hard timeout: kill the command after the (clamped) timeout. The
		// kill fires 'close', which closes the stream and decrements in-flight via
		// finish(). Always armed, since every command is bound by SANDBOX_MAX_EXEC_MS.
		const timeout = setTimeout(() => stream.kill("SIGKILL"), timeoutMs);
		const finish = () => {
			if (settled) {
				return;
			}
			settled = true;
			clearTimeout(timeout);
			this.endOp(record.id);
			void this.store.touch(record.id);
		};

		// Once settled (closed, errored or cancelled by the client) the controller
		// must not be touched again: closing a cancelled stream throws, and an
		// uncaught throw here would take down the whole service.
		return new ReadableStream<Uint8Array>(
			{
				start(controller) {
					const forward = (chunk: Buffer) => {
						if (settled) {
							return;
						}
						sink?.(chunk.toString());
						try {
							enqueueSandboxOutput(controller, new Uint8Array(chunk));
						} catch (error) {
							finish();
							controller.error(error);
							stream.kill();
						}
					};
					stream.onStdout(forward);
					stream.onStderr(forward);
					stream.onError((err) => {
						if (settled) {
							return;
						}
						finish();
						controller.error(err);
					});
					stream.onClose(() => {
						if (settled) {
							return;
						}
						finish();
						controller.close();
					});
				},
				cancel() {
					finish();
					stream.kill();
				},
			},
			new ByteLengthQueuingStrategy({ highWaterMark: SANDBOX_OUTPUT_LIMIT }),
		);
	}

	// --- Background processes: fire-and-forget commands observed later by id. ---

	private procDir(processId: string): string {
		validateProcessId(processId);
		return `${this.runtime.procDir}/${processId}`;
	}

	/**
	 * Start a long-running command detached from the request. The command runs
	 * under `setsid` (its own process group, so killProcess can take down the whole
	 * tree); a wrapper script records the pgid, captures combined output to a log
	 * file, and writes the exit code on completion. Returns as soon as the process
	 * is launched, with its handle.
	 */
	async startProcess(
		scope: SandboxScope,
		command: string,
		options?: ProcessOptions,
		launch?: SandboxLaunchOptions,
		sessionId?: string,
	): Promise<SandboxProcessInfo> {
		if (options?.processId !== undefined) {
			validateProcessId(options.processId);
			return await this.ensureProcess(
				scope,
				command,
				options,
				launch,
				sessionId,
			);
		}
		const record = await this.ensureRunning(scope, launch);
		if (record.protectedLease) {
			throw new PrivateProfileError("LEASE_INVALID");
		}
		if (!record.containerId) {
			throw new Error("Sandbox container not available");
		}
		const session = this.getSession(scope, sessionId);
		const processId = randomUUID();
		const dir = this.procDir(processId);
		const startedAt = new Date();
		const env = this.resolveEnv(session, options?.env);
		const script = [
			`PROC_DIR=${shellQuote(dir)}`,
			`echo $$ > "$PROC_DIR/pgid"`,
			this.withSecretEnv(":", env),
			`{`,
			command,
			`} > "$PROC_DIR/log" 2>&1`,
			`echo $? > "$PROC_DIR/exit"`,
			``,
		].join("\n");
		const containerId = record.containerId;
		// The runtime's writeFile creates the parent dir; the run script and the raw
		// command file (piped via stdin, so quoting-safe) live there.
		await this.runtime.writeFile(containerId, `${dir}/run.sh`, script);
		await this.runtime.writeFile(containerId, `${dir}/cmd`, command);
		await this.runtime.writeFile(
			containerId,
			`${dir}/started`,
			String(startedAt.getTime()),
		);
		await this.runtime.execDetached(
			containerId,
			`setsid sh ${shellQuote(`${dir}/run.sh`)}`,
			{
				cwd: this.resolveCwd(session, options?.cwd),
				env,
			},
		);
		const pid = await this.readProcessPid(containerId, dir);
		await this.store.touch(record.id);
		return {
			id: processId,
			pid,
			command,
			status: "running",
			exitCode: null,
			startedAt: startedAt.toISOString(),
		};
	}

	/** Poll the pgid file the run script writes first; returns null if never set. */
	private async readProcessPid(
		containerId: string,
		dir: string,
	): Promise<number | null> {
		for (let attempt = 0; attempt < 20; attempt++) {
			const result = await this.runtime.exec(
				containerId,
				`cat ${shellQuote(`${dir}/pgid`)} 2>/dev/null`,
			);
			const pid = Number.parseInt(result.stdout.trim(), 10);
			if (Number.isFinite(pid) && pid > 0) {
				return pid;
			}
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
		return null;
	}

	async peekProcess(
		scope: SandboxScope,
		processId: string,
	): Promise<SandboxProcessInfo | null> {
		const record = await this.store.find(scope);
		if (
			!record?.containerId ||
			(await this.runtime.state(record.containerId)) !== "running"
		) {
			return null;
		}
		const result = await this.withInFlight(record.id, () =>
			this.runtime.exec(
				record.containerId!,
				listProcessesScript(this.runtime.procDir),
			),
		);
		if (result.truncated || result.exitCode !== 0) {
			throw new Error("Cannot inspect sandbox process");
		}
		return (
			parseProcessLines(result.stdout).find((proc) => proc.id === processId) ??
			null
		);
	}

	async processLogChunk(
		scope: SandboxScope,
		processId: string,
		offset: number,
		maxBytes: number,
	) {
		if (
			!Number.isSafeInteger(offset) ||
			offset < 0 ||
			!Number.isSafeInteger(maxBytes) ||
			maxBytes < 1 ||
			maxBytes > 65536
		) {
			throw new Error("Invalid log range");
		}
		const record = await this.store.find(scope);
		if (
			!record?.containerId ||
			(await this.runtime.state(record.containerId)) !== "running"
		) {
			throw new Error("Build runtime disappeared");
		}
		const path = shellQuote(`${this.procDir(processId)}/log`);
		const result = await this.withInFlight(record.id, () =>
			this.runtime.exec(
				record.containerId!,
				`dd if=${path} bs=1 skip=${String(offset)} count=${String(maxBytes)} 2>/dev/null | base64`,
			),
		);
		if (result.truncated || result.exitCode !== 0) {
			throw new Error("Cannot read process logs");
		}
		const bytes = Buffer.from(result.stdout.replace(/\s/g, ""), "base64");
		return {
			chunk: bytes.toString("base64"),
			nextOffset: offset + bytes.length,
		};
	}

	async download(
		scope: SandboxScope,
		path: string,
		signal?: AbortSignal,
		maxBytes?: number,
	): Promise<ReadableStream<Uint8Array>> {
		if (
			maxBytes !== undefined &&
			(!Number.isSafeInteger(maxBytes) || maxBytes <= 0)
		) {
			throw new Error("Invalid artifact transfer limit");
		}
		const record = await this.store.find(scope);
		if (record?.protectedLease) {
			throw new PrivateProfileError("PROTECTION_UNAVAILABLE");
		}
		if (
			!record?.containerId ||
			(await this.runtime.state(record.containerId)) !== "running" ||
			!this.runtime.download
		) {
			throw new Error("Artifact runtime unavailable");
		}
		this.beginOp(record.id);
		let reader: ReadableStreamDefaultReader<Uint8Array>;
		try {
			reader = (
				await this.runtime.download(
					record.containerId,
					this.resolvePath(undefined, path),
					signal,
					maxBytes,
				)
			).getReader();
		} catch (error) {
			this.endOp(record.id);
			throw error;
		}
		let ended = false;
		const finish = () => {
			if (!ended) {
				ended = true;
				this.endOp(record.id);
			}
		};
		return new ReadableStream<Uint8Array>({
			pull: async (controller) => {
				try {
					const result = await reader.read();
					if (result.done) {
						finish();
						controller.close();
					} else {
						controller.enqueue(result.value);
					}
				} catch (error) {
					finish();
					controller.error(error);
				}
			},
			cancel: async (reason) => {
				try {
					await reader.cancel(reason);
				} finally {
					finish();
				}
			},
		});
	}

	async listProcesses(
		scope: SandboxScope,
		launch?: SandboxLaunchOptions,
	): Promise<SandboxProcessInfo[]> {
		const stored = await this.store.find(scope);
		const record = stored?.protectedLease
			? stored
			: await this.ensureRunning(scope, launch);
		if (
			record.protectedLease &&
			(!record.containerId ||
				(await this.runtime.state(record.containerId)) !== "running")
		) {
			return [];
		}
		if (!record.containerId) {
			throw new Error("Sandbox container not available");
		}
		const result = await this.withInFlight(record.id, () =>
			this.runtime.exec(
				record.containerId!,
				listProcessesScript(this.runtime.procDir),
			),
		);
		await this.store.touch(record.id);
		if (result.truncated) {
			throw new Error("Sandbox process listing exceeded the output limit");
		}
		return parseProcessLines(result.stdout);
	}

	async getProcess(
		scope: SandboxScope,
		processId: string,
		launch?: SandboxLaunchOptions,
	): Promise<SandboxProcessInfo | null> {
		const all = await this.listProcesses(scope, launch);
		return all.find((proc) => proc.id === processId) ?? null;
	}

	async getProcessLogs(
		scope: SandboxScope,
		processId: string,
		launch?: SandboxLaunchOptions,
	): Promise<{ logs: string }> {
		const stored = await this.store.find(scope);
		const record = stored?.protectedLease
			? stored
			: await this.ensureRunning(scope, launch);
		if (
			record.protectedLease &&
			(!record.containerId ||
				(await this.runtime.state(record.containerId)) !== "running")
		) {
			throw new PrivateProfileError("PROTECTION_UNAVAILABLE");
		}
		if (!record.containerId) {
			throw new Error("Sandbox container not available");
		}
		const result = await this.withInFlight(record.id, () =>
			this.runtime.exec(
				record.containerId!,
				`cat ${shellQuote(`${this.procDir(processId)}/log`)} 2>/dev/null`,
			),
		);
		await this.store.touch(record.id);
		if (result.truncated) {
			throw new Error(
				"Sandbox logs exceeded the output limit; use streamProcessLogs",
			);
		}
		return { logs: result.stdout };
	}

	/**
	 * Stream a process's combined output live: replay the log from the top, follow
	 * it, and stop once the exit file appears. A provider may end a single follow
	 * command early (Boat caps commands at 10 minutes), so the follow resumes from
	 * the bytes already sent until the process has exited. The stream is counted
	 * as in-flight so the idle sweeper won't suspend the sandbox while a client is
	 * attached.
	 */
	async streamProcessLogs(
		scope: SandboxScope,
		processId: string,
		launch?: SandboxLaunchOptions,
	): Promise<ReadableStream<Uint8Array>> {
		const stored = await this.store.find(scope);
		const record = stored?.protectedLease
			? stored
			: await this.ensureRunning(scope, launch);
		if (
			record.protectedLease &&
			(!record.containerId ||
				(await this.runtime.state(record.containerId)) !== "running")
		) {
			throw new PrivateProfileError("PROTECTION_UNAVAILABLE");
		}
		if (!record.containerId) {
			throw new Error("Sandbox container not available");
		}
		const containerId = record.containerId;
		const runtime = this.runtime;
		const dir = shellQuote(this.procDir(processId));
		await this.store.touch(record.id);

		this.beginOp(record.id);
		let settled = false;
		const finish = () => {
			if (settled) {
				return;
			}
			settled = true;
			this.endOp(record.id);
			void this.store.touch(record.id);
		};

		let sent = 0;
		let current: RuntimeExecStream | undefined;
		return new ReadableStream<Uint8Array>(
			{
				start(controller) {
					const fail = (err: unknown) => {
						if (settled) {
							return;
						}
						finish();
						controller.error(err);
						current?.kill();
					};
					const forward = (chunk: Buffer) => {
						if (settled) {
							return;
						}
						try {
							enqueueSandboxOutput(controller, new Uint8Array(chunk));
						} catch (error) {
							fail(error);
						}
					};
					const follow = () => {
						const script = `d=${dir}; [ -d "$d" ] || exit 0; tail -c +${String(sent + 1)} -f "$d/log" 2>/dev/null & tp=$!; while [ ! -f "$d/exit" ]; do sleep 0.3; done; sleep 0.3; kill "$tp" 2>/dev/null`;
						const stream = runtime.execStream(containerId, script);
						current = stream;
						stream.onStdout((chunk) => {
							if (settled) {
								return;
							}
							sent += chunk.length;
							forward(chunk);
						});
						stream.onStderr(forward);
						stream.onError(fail);
						stream.onClose(() => {
							if (settled) {
								return;
							}
							// Re-follow only on a positive "still running" answer; any other
							// result (exited, or the sandbox itself is gone) ends the stream.
							runtime
								.exec(
									containerId,
									`[ -d ${dir} ] && [ ! -f ${dir}/exit ] && exit ${String(PROCESS_STILL_RUNNING)}; exit 0`,
								)
								.then((check) => {
									if (settled) {
										return;
									}
									if (check.exitCode === PROCESS_STILL_RUNNING) {
										follow();
									} else {
										finish();
										controller.close();
									}
								}, fail);
						});
					};
					follow();
				},
				cancel() {
					// Settle first: a provider may fire onClose synchronously from kill(),
					// which would otherwise run the liveness check for nothing.
					finish();
					current?.kill();
				},
			},
			new ByteLengthQueuingStrategy({ highWaterMark: SANDBOX_OUTPUT_LIMIT }),
		);
	}

	async killProcess(
		scope: SandboxScope,
		processId: string,
		launch?: SandboxLaunchOptions,
	): Promise<void> {
		const record = await this.ensureRunning(scope, launch);
		if (!record.containerId) {
			throw new Error("Sandbox container not available");
		}
		const dir = shellQuote(this.procDir(processId));
		// Negative pgid signals the whole process group (the setsid session). Record
		// a synthetic exit code if the process didn't get to write its own, so the
		// handle reads back as a finished (failed) process rather than "dead".
		const script = `d=${dir}; pid=$(cat "$d/pgid" 2>/dev/null || echo ""); if [ -n "$pid" ]; then kill -TERM "-$pid" 2>/dev/null; sleep 0.2; kill -KILL "-$pid" 2>/dev/null; fi; [ -f "$d/exit" ] || echo 137 > "$d/exit"`;
		await this.withInFlight(record.id, () =>
			this.runtime.exec(record.containerId!, script),
		);
		await this.store.touch(record.id);
	}

	/** True if any background process in the container is still alive. */
	private async hasLiveProcesses(containerId: string): Promise<boolean> {
		try {
			const result = await this.runtime.exec(
				containerId,
				hasLiveProcessScript(this.runtime.procDir),
			);
			return result.stdout.includes("yes");
		} catch {
			return false;
		}
	}

	async writeFile(
		scope: SandboxScope,
		path: string,
		content: string,
		launch?: SandboxLaunchOptions,
		sessionId?: string,
	): Promise<void> {
		const record = await this.ensureRunning(scope, launch);
		if (record.protectedLease) {
			throw new PrivateProfileError("PROTECTION_UNAVAILABLE");
		}
		if (!record.containerId) {
			throw new Error("Sandbox container not available");
		}
		const session = this.getSession(scope, sessionId);
		const containerId = record.containerId;
		await this.withInFlight(record.id, () =>
			this.runtime.writeFile(
				containerId,
				this.resolvePath(session, path),
				content,
			),
		);
		await this.store.touch(record.id);
	}

	async readFile(
		scope: SandboxScope,
		path: string,
		sessionId?: string,
		launch?: SandboxLaunchOptions,
	): Promise<{ content: string }> {
		const record = await this.ensureRunning(scope, launch);
		if (record.protectedLease) {
			throw new PrivateProfileError("PROTECTION_UNAVAILABLE");
		}
		if (!record.containerId) {
			throw new Error("Sandbox container not available");
		}
		const session = this.getSession(scope, sessionId);
		const containerId = record.containerId;
		const fullPath = this.resolvePath(session, path);
		const viaApi = await this.withInFlight(record.id, () =>
			this.runtime.readFile
				? this.runtime.readFile(containerId, fullPath)
				: Promise.resolve(undefined),
		);
		if (viaApi !== undefined) {
			await this.store.touch(record.id);
			return { content: viaApi };
		}
		const result = await this.withInFlight(record.id, () =>
			this.runtime.exec(containerId, `cat ${shellQuote(fullPath)}`),
		);
		if (result.truncated) {
			throw new Error("Sandbox file exceeded the output limit");
		}
		if (result.exitCode !== 0) {
			throw new Error(`readFile failed: ${redactCredentials(result.stderr)}`);
		}
		await this.store.touch(record.id);
		return { content: result.stdout };
	}

	async deleteFile(
		scope: SandboxScope,
		path: string,
		sessionId?: string,
		launch?: SandboxLaunchOptions,
	): Promise<void> {
		const record = await this.ensureRunning(scope, launch);
		if (record.protectedLease) {
			throw new PrivateProfileError("PROTECTION_UNAVAILABLE");
		}
		if (!record.containerId) {
			throw new Error("Sandbox container not available");
		}
		const session = this.getSession(scope, sessionId);
		const containerId = record.containerId;
		await this.withInFlight(record.id, () =>
			this.runtime.exec(
				containerId,
				`rm -rf ${shellQuote(this.resolvePath(session, path))}`,
			),
		);
		await this.store.touch(record.id);
	}

	async mkdir(
		scope: SandboxScope,
		path: string,
		options?: { recursive?: boolean },
		sessionId?: string,
		launch?: SandboxLaunchOptions,
	): Promise<void> {
		const record = await this.ensureRunning(scope, launch);
		if (record.protectedLease) {
			throw new PrivateProfileError("PROTECTION_UNAVAILABLE");
		}
		if (!record.containerId) {
			throw new Error("Sandbox container not available");
		}
		const session = this.getSession(scope, sessionId);
		const flag = options?.recursive === false ? "" : "-p ";
		const containerId = record.containerId;
		const result = await this.withInFlight(record.id, () =>
			this.runtime.exec(
				containerId,
				`mkdir ${flag}${shellQuote(this.resolvePath(session, path))}`,
			),
		);
		if (result.exitCode !== 0) {
			throw new Error(`mkdir failed: ${redactCredentials(result.stderr)}`);
		}
		await this.store.touch(record.id);
	}

	async listFiles(
		scope: SandboxScope,
		path: string,
		sessionId?: string,
		launch?: SandboxLaunchOptions,
	): Promise<FileEntry[]> {
		const record = await this.ensureRunning(scope, launch);
		if (record.protectedLease) {
			throw new PrivateProfileError("PROTECTION_UNAVAILABLE");
		}
		if (!record.containerId) {
			throw new Error("Sandbox container not available");
		}
		const session = this.getSession(scope, sessionId);
		const resolved = this.resolvePath(session, path);
		const containerId = record.containerId;
		// One entry per line: "<type>\t<name>\t<size>"
		const script = `cd ${shellQuote(resolved)} && for f in * .[!.]*; do [ -e "$f" ] || continue; if [ -d "$f" ]; then printf 'directory\\t%s\\t0\\n' "$f"; else printf 'file\\t%s\\t%s\\n' "$f" "$(wc -c < "$f")"; fi; done`;
		const result = await this.withInFlight(record.id, () =>
			this.runtime.exec(containerId, script),
		);
		if (result.exitCode !== 0) {
			throw new Error(`listFiles failed: ${redactCredentials(result.stderr)}`);
		}
		if (result.truncated) {
			throw new Error("Sandbox file listing exceeded the output limit");
		}
		await this.store.touch(record.id);
		return result.stdout
			.split("\n")
			.filter((line) => line.trim().length > 0)
			.map((line) => {
				const [type, name, size] = line.split("\t");
				return {
					name,
					path: path.endsWith("/") ? `${path}${name}` : `${path}/${name}`,
					type: type === "directory" ? "directory" : "file",
					size: Number(size) || 0,
				} satisfies FileEntry;
			});
	}

	async gitCheckout(
		scope: SandboxScope,
		repoUrl: string,
		options?: GitCheckoutOptions,
		launch?: SandboxLaunchOptions,
		sessionId?: string,
	): Promise<void> {
		const authEnv = gitAuthEnv(repoUrl, options?.token);
		const record = await this.ensureRunning(scope, launch);
		if (record.protectedLease) {
			throw new PrivateProfileError("PROTECTION_UNAVAILABLE");
		}
		if (!record.containerId) {
			throw new Error("Sandbox container not available");
		}
		const session = this.getSession(scope, sessionId);
		const parts = ["git clone"];
		if (options?.depth) {
			parts.push(`--depth ${Math.floor(options.depth)}`);
		}
		if (options?.branch) {
			parts.push(`--branch ${shellQuote(options.branch)}`);
		}
		parts.push("--", shellQuote(repoUrl));
		if (options?.targetDir) {
			parts.push(shellQuote(options.targetDir));
		}
		const command = parts.join(" ");
		const sink = this.execSink(record.externalId, command);
		const containerId = record.containerId;
		const env = { ...this.resolveEnv(session), ...authEnv };
		const result = await this.withInFlight(record.id, () =>
			this.runtime.exec(containerId, this.withSecretEnv(command, env), {
				cwd: this.resolveCwd(session),
				env,
				onOutput: sink ? (chunk) => sink(chunk) : undefined,
				timeoutMs: this.resolveExecTimeoutMs(),
			}),
		);
		if (result.exitCode !== 0) {
			throw new Error(
				`gitCheckout failed: ${redactCredentials(result.stderr)}`,
			);
		}
		await this.store.touch(record.id);
	}

	async setEnvVars(
		scope: SandboxScope,
		vars: Record<string, string>,
		sessionId?: string,
		launch?: SandboxLaunchOptions,
	): Promise<void> {
		assertEnvVars(vars);
		const record = await this.ensureRunning(scope, launch);
		if (record.protectedLease) {
			throw new PrivateProfileError("PROTECTION_UNAVAILABLE");
		}
		const session = this.getSession(scope, sessionId);
		if (session) {
			const env = { ...session.env, ...vars };
			if (envBytes(env) > MAX_ENV_TOTAL_BYTES) {
				throw envTotalError();
			}
			session.env = env;
			return;
		}
		if (!record.containerId) {
			throw new Error("Sandbox container not available");
		}
		const containerId = record.containerId;
		await this.withInFlight(record.id, () =>
			this.writeRuntimeEnv(containerId, vars),
		);
		await this.store.touch(record.id);
		this.runtimeEnv.set(record.id, {
			...(this.runtimeEnv.get(record.id) ?? {}),
			...vars,
		});
	}

	/** Whether this call destroyed it; false also if the provider refused. */
	async destroy(scope: SandboxScope, idleBefore?: Date): Promise<boolean> {
		return (await this.requestDeletion(scope, idleBefore)).destroyed;
	}

	/**
	 * `destroy` for callers that tell a refused deletion apart. `deletion` is left
	 * out if it could not be read; the deletion itself then went through.
	 * `erased` is set only with `confirmErasure`, and only if the provider reported
	 * the erase as completed; without it nothing is known about the files.
	 */
	async requestDeletion(
		scope: SandboxScope,
		idleBefore?: Date,
		options?: { confirmErasure?: boolean },
	): Promise<{
		destroyed: boolean;
		deletion?: SandboxDeletion;
		erased?: true;
	}> {
		assertGenericExecutionScope(scope);
		if (options?.confirmErasure && !this.runtime.confirmsErasure) {
			throw new SandboxGuardError("guard_unsupported");
		}
		const protectedRecord = await this.store.find(scope);
		if (protectedRecord?.protectedLease) {
			if (
				idleBefore &&
				(protectedRecord.protectedLease.expiresAt > Date.now() ||
					(protectedRecord.status !== "sleeping" &&
						protectedRecord.status !== "stopped") ||
					protectedRecord.lastActiveAt >= idleBefore ||
					this.isBusy(protectedRecord.id))
			) {
				return { destroyed: false, deletion: "none" };
			}
			if (!this.protectedOperations) {
				throw new PrivateProfileError("PROTECTION_UNAVAILABLE");
			}
			await this.protectedOperations.cleanup(scope, protectedRecord, "destroy");
			return { destroyed: true, deletion: "none" };
		}
		return await this.withLifecycleLock(scope, async () => {
			let existing = await this.store.find(scope);
			if (!existing) {
				return { destroyed: false, deletion: "none" };
			}
			if (existing.status === "destroyed") {
				return {
					destroyed: false,
					deletion: await this.deletionOf(existing.id, "none"),
				};
			}
			if (
				idleBefore &&
				((existing.status !== "sleeping" && existing.status !== "stopped") ||
					existing.lastActiveAt >= idleBefore ||
					this.isBusy(existing.id))
			) {
				return { destroyed: false, deletion: "none" };
			}
			existing =
				(await this.settleExpiredCreation(scope, existing)) ?? existing;
			if (
				existing.creationAttempt &&
				existing.creationAttempt.allocatedHandle === null
			) {
				throw new SandboxCreationPendingError();
			}
			const outcome = await this.runtime.destroy(
				existing.containerId,
				existing.volumeName,
				existing.id,
				...(options?.confirmErasure ? [{ confirmErasure: true }] : []),
			);
			this.runtimeEnv.delete(existing.id);
			await this.store.update(existing.id, {
				status: "destroyed",
				containerId: null,
				creationAttempt: null,
			});
			// Also a refusal of an earlier machine of this sandbox.
			const deletion =
				outcome === "refused"
					? outcome
					: await this.deletionOf(
							existing.id,
							existing.containerId ? "accepted" : "none",
						);
			// Without a machine of its own, the refusal is all that happened here.
			if (
				outcome === "refused" ||
				(!existing.containerId && deletion === "refused")
			) {
				this.logger.info("Sandbox stopped, deletion refused", {
					sandboxId: existing.id,
				});
				return { destroyed: false, deletion };
			}
			this.logger.info("Sandbox destroyed", { sandboxId: existing.id });
			return {
				destroyed: true,
				deletion,
				...(outcome === "erased" && deletion === "accepted"
					? { erased: true as const }
					: {}),
			};
		});
	}

	/** "refused" while a refusal is open, else `settled`; undefined if unknown. */
	private async deletionOf(
		id: string,
		settled: "accepted" | "none",
	): Promise<SandboxDeletion | undefined> {
		try {
			return (await this.runtime.deletionRefusedSince?.(id))
				? "refused"
				: settled;
		} catch (error) {
			// The deletion went through; a failed look must not undo the answer.
			this.logger.warn("Could not read whether a deletion was refused", {
				sandboxId: id,
				error: error instanceof Error ? error.message : String(error),
			});
			return undefined;
		}
	}

	/**
	 * What became of the deletion, from Ploy's own data and also days later. Like
	 * `resourceRecord`: no lock, no write, and the idle time does not move.
	 */
	async deletionState(scope: SandboxScope): Promise<SandboxDeletionState> {
		assertGenericExecutionScope(scope);
		const record = await this.store.find(scope);
		if (!record) {
			return { state: "none" };
		}
		const refusedAt = await this.runtime.deletionRefusedSince?.(record.id);
		if (refusedAt) {
			return { state: "refused", refusedSince: refusedAt.getTime() };
		}
		// A record with a reason was retired without a request.
		const isRequested =
			record.status === "destroyed" &&
			!record.destroyedReason &&
			!record.protectedLease;
		return { state: isRequested ? "accepted" : "none" };
	}

	/**
	 * Retire a record whose provider machine is gone according to read-only
	 * provider evidence. Never deletes provider resources. Skips records whose
	 * handle changed, that are busy, protected, touched or created at/after
	 * `settledBefore`, or whose creation outcome is still unknown.
	 */
	async retireMissing(
		scope: SandboxScope,
		handle: string,
		settledBefore: Date,
		inspect: (handle: string) => Promise<SandboxInspectionState>,
	): Promise<"missing" | "destroyed" | null> {
		return await this.withLifecycleLock(scope, async () => {
			const existing = await this.store.find(scope);
			if (
				!existing ||
				existing.status === "destroyed" ||
				existing.containerId !== handle ||
				existing.protectedLease ||
				existing.creationAttempt?.allocatedHandle === null ||
				(existing.creationAttempt &&
					existing.creationAttempt.createdAt >= settledBefore.getTime()) ||
				existing.lastActiveAt >= settledBefore ||
				this.isBusy(existing.id)
			) {
				return null;
			}
			const state = await inspect(handle);
			if (state !== "missing" && state !== "destroyed") {
				return null;
			}
			this.runtimeEnv.delete(existing.id);
			await this.store.update(existing.id, {
				status: "destroyed",
				containerId: null,
				creationAttempt: null,
				destroyedReason: `provider_${state}`,
			});
			this.logger.info("Sandbox retired: provider machine gone", {
				sandboxId: existing.id,
				providerState: state,
			});
			return state;
		});
	}

	async stop(scope: SandboxScope): Promise<void> {
		assertGenericExecutionScope(scope);
		const protectedRecord = await this.store.find(scope);
		if (protectedRecord?.protectedLease) {
			if (!this.protectedOperations) {
				throw new PrivateProfileError("PROTECTION_UNAVAILABLE");
			}
			await this.protectedOperations.cleanup(scope, protectedRecord, "stop");
			return;
		}
		await this.withLifecycleLock(scope, async () => {
			const existing = await this.store.find(scope);
			if (!existing?.containerId) {
				return;
			}
			if (
				scope.externalId.startsWith(BUILD_SANDBOX_PREFIX) &&
				(await this.runtime.state(existing.containerId)) === "running"
			) {
				await this.scrubBuildFiles(existing.containerId);
			}
			await this.runtime.stop(existing.containerId);
			await this.store.update(existing.id, { status: "stopped" });
		});
	}

	/** `stop()` of the worker binding; see {@link stopRun}. */
	async stopRun(scope: SandboxScope, run: string): Promise<SandboxStopResult> {
		assertGenericExecutionScope(scope);
		let hasLock = false;
		try {
			return await this.withLifecycleLock(
				scope,
				async () => {
					hasLock = true;
					return await stopRun(scope, run, {
						store: this.store,
						runtime: this.runtime,
						logger: this.logger,
					});
				},
				{ wait: false },
			);
		} catch (error) {
			if (hasLock) {
				throw error;
			}
			// Something else starts, stops or looks at it: nothing was sent.
			return { outcome: "refused" };
		}
	}

	/**
	 * Suspend every sandbox the store reports as idle past its `sleepAfterS`:
	 * stop the container (the volume — and thus the filesystem — survives) and
	 * mark it `sleeping`. A subsequent command resumes it via `ensureRunning`,
	 * which restarts the stopped container. Stores without `listIdle` (the
	 * emulator) never suspend, so this is a no-op in dev. Returns how many were
	 * suspended.
	 */
	async suspendIdle(): Promise<number> {
		if (!this.store.listIdle) {
			return 0;
		}
		const idle = await this.store.listIdle();
		let suspended = 0;
		for (const record of idle) {
			if (record.externalId.startsWith(PRIVATE_EXECUTION_SANDBOX_PREFIX)) {
				continue;
			}
			try {
				if (await this.suspendIfIdle(record)) {
					suspended += 1;
					this.logger.info("Sandbox suspended (idle)", {
						sandboxId: record.id,
						externalId: record.externalId,
					});
				}
			} catch (error) {
				this.logger.error("Failed to suspend idle sandbox", {
					sandboxId: record.id,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
		return suspended;
	}

	/** Write the launch env files that every command sources. */
	private async writeLaunchEnv(
		containerId: string,
		prep: LaunchPreparation,
	): Promise<void> {
		if (prep.privateEnv) {
			await this.writeEnvFile(
				containerId,
				this.launchEnvFile,
				prep.privateEnv,
				prep.privateEnvOverrides,
			);
		}
		if (prep.secretEnv) {
			await this.writeSecretEnv(containerId, prep.secretEnv);
		}
	}

	/**
	 * Remove a build's credentials and inputs (launch env, secret env, job,
	 * packed artifact) so they never outlive the build or reach a snapshot.
	 */
	private async scrubBuildFiles(containerId: string): Promise<void> {
		const paths = [
			this.runtime.secretEnvFile,
			this.launchEnvFile,
			this.resolvePath(undefined, "job.json"),
			this.resolvePath(undefined, "result.pack"),
		];
		const cleaned = await this.runtime.exec(
			containerId,
			`rm -f -- ${paths.map(shellQuote).join(" ")}`,
		);
		if (cleaned.exitCode !== 0) {
			throw new Error("Build credential cleanup failed");
		}
	}

	/**
	 * Prepare a still-running build sandbox for the next build instead of
	 * stopping and resuming it: kill whatever the last attempt left running,
	 * scrub its files and re-apply a freshly prepared launch env. Returns false,
	 * changing nothing, when the sandbox isn't running and idle, or when its
	 * launch env is baked into the container and can't be refreshed in place;
	 * the caller then stops and relaunches it as before.
	 */
	async reuseBuild(
		scope: SandboxScope,
		launch?: SandboxLaunchOptions,
	): Promise<boolean> {
		if (!scope.externalId.startsWith(BUILD_SANDBOX_PREFIX)) {
			throw new Error("Only build sandboxes can be reused");
		}
		return await this.withLifecycleLock(scope, async () => {
			const existing = await this.store.find(scope);
			if (
				!existing?.containerId ||
				existing.status !== "running" ||
				this.isBusy(existing.id) ||
				(await this.runtime.state(existing.containerId)) !== "running" ||
				(await this.isStale(existing.containerId))
			) {
				return false;
			}
			const prep = await this.prepareLaunch(scope, launch);
			if (Object.keys(prep.env).length > 0) {
				return false;
			}
			const containerId = existing.containerId;
			await this.withInFlight(existing.id, async () => {
				const killed = await this.runtime.exec(
					containerId,
					killAllProcessesScript(this.runtime.procDir),
				);
				if (killed.exitCode !== 0) {
					throw new Error("Could not stop the previous build's processes");
				}
				await this.scrubBuildFiles(containerId);
				await this.writeLaunchEnv(containerId, prep);
			});
			await this.store.update(existing.id, idleSettings(launch));
			this.logger.info("Build sandbox reused", {
				sandboxId: existing.id,
				externalId: scope.externalId,
			});
			return true;
		});
	}

	/**
	 * Finish a build but keep its sandbox running for the next one: scrub the
	 * build's files now (a stop would), and restart the idle clock so the sweeper
	 * suspends it once it has sat unused for its `sleepAfterS`.
	 */
	async releaseBuild(scope: SandboxScope): Promise<void> {
		if (!scope.externalId.startsWith(BUILD_SANDBOX_PREFIX)) {
			throw new Error("Only build sandboxes can be released");
		}
		await this.withLifecycleLock(scope, async () => {
			const existing = await this.store.find(scope);
			if (
				!existing?.containerId ||
				(await this.runtime.state(existing.containerId)) !== "running"
			) {
				return;
			}
			await this.scrubBuildFiles(existing.containerId);
			await this.store.touch(existing.id);
		});
	}

	/**
	 * Suspend one idle candidate. With its owning project known, this runs under
	 * the lifecycle lock and re-reads the record, so a build reusing the sandbox
	 * meanwhile (which touches it) is never stopped underneath.
	 *
	 * A command reuses a running machine without that lock, and one that came to
	 * another instance is not in `inFlight` here. So the record leaves "running"
	 * before the machine is stopped, on condition that nobody used it since; the
	 * command then sees the status and waits for the lock (like {@link stopRun}).
	 * The mark is "provisioning", which `listIdle` returns too: if this process
	 * dies before the stop, the next sweep finishes it.
	 */
	private async suspendIfIdle(candidate: SandboxRecord): Promise<boolean> {
		const suspend = async (record: SandboxRecord): Promise<boolean> => {
			// Never suspend a sandbox with a command in flight, even if its
			// lastActiveAt looks stale (e.g. a long streamed run).
			if (this.isBusy(record.id)) {
				return false;
			}
			const { runs } = this.store;
			// The state of a protected lease is kept by its own service.
			const isMarked = runs !== undefined && !record.protectedLease;
			if (
				record.containerId &&
				(await this.runtime.state(record.containerId)) === "running"
			) {
				try {
					// Suspending would kill any live background process.
					if (await this.hasLiveProcesses(record.containerId)) {
						return false;
					}
					if (
						isMarked &&
						!(await runs.moveStatus(record.id, record.status, "provisioning", {
							lastActiveAt: record.lastActiveAt,
						}))
					) {
						return false;
					}
					if (record.externalId.startsWith(BUILD_SANDBOX_PREFIX)) {
						await this.scrubBuildFiles(record.containerId);
					}
					await this.runtime.stop(record.containerId);
				} catch (error) {
					// The provider can archive it between the state check and cleanup.
					if ((await this.runtime.state(record.containerId)) === "running") {
						if (isMarked) {
							await runs.moveStatus(record.id, "provisioning", record.status);
						}
						throw error;
					}
				}
			}
			await this.store.update(record.id, { status: "sleeping" });
			return true;
		};
		if (!candidate.projectId) {
			return await suspend(candidate);
		}
		const scope: SandboxScope = {
			organizationId: candidate.organizationId ?? "",
			projectId: candidate.projectId,
			bindingName: "",
			externalId: candidate.externalId,
		};
		return await this.withLifecycleLock(
			scope,
			async () => {
				const current = await this.store.find(scope);
				if (
					!current ||
					(current.status !== "running" && current.status !== "provisioning") ||
					current.lastActiveAt.getTime() !== candidate.lastActiveAt.getTime()
				) {
					return false;
				}
				return await suspend(current);
			},
			{ wait: false },
		);
	}

	/**
	 * Whether the scope's running sandbox still has a live background process,
	 * without launching or resuming it. A released build sandbox has none: its
	 * agent exited and it now waits for the next build or the idle sweeper.
	 */
	async hasRunningProcesses(scope: SandboxScope): Promise<boolean> {
		const existing = await this.store.find(scope);
		if (
			!existing?.containerId ||
			(await this.runtime.state(existing.containerId)) !== "running"
		) {
			return false;
		}
		return await this.hasLiveProcesses(existing.containerId);
	}

	private async ensureProcess(
		scope: SandboxScope,
		command: string,
		options: ProcessOptions,
		launch?: SandboxLaunchOptions,
		sessionId?: string,
	): Promise<SandboxProcessInfo> {
		const record = await this.ensureRunning(scope, launch);
		if (!record.containerId) {
			throw new Error("Sandbox container not available");
		}
		const containerId = record.containerId;
		const processId = options.processId!;
		const dir = this.procDir(processId);
		const session = this.getSession(scope, sessionId);
		const actor = record.protectedLease
			? await this.actorCommand(record, command, {
					cwd: this.resolveCwd(session, options.cwd),
					env: this.resolveEnv(session, options.env),
				})
			: undefined;
		const cwd = actor?.options.cwd ?? this.resolveCwd(session, options.cwd);
		const env = actor?.options.env ?? this.resolveEnv(session, options.env);

		return await this.withInFlight(record.id, async () => {
			const prepared = await this.runtime.exec(
				containerId,
				prepareProcessScript(
					dir,
					actor?.command ?? command,
					cwd,
					env,
					actor ? ":" : this.withSecretEnv(":", env),

					`${this.runtime.workdir}/.ploy-process-claims/${processId}`,
					containerId,
				),
			);
			if (prepared.exitCode === 73) {
				throw new ProcessStartError(
					"process_conflict",
					"processId already belongs to a different command, cwd or environment",
				);
			}
			if (prepared.truncated || prepared.exitCode !== 0) {
				throw new ProcessStartError(
					"process_uncertain",
					"Process preparation is incomplete or uncertain; reconcile the same processId, never blindly launch a new one",
				);
			}
			// Retrying delivery is safe: run.sh claims its launch exactly once inside the sandbox.
			try {
				await this.runtime.execDetached(
					containerId,
					`setsid sh ${shellQuote(`${dir}/run.sh`)}`,
					{ cwd, env },
				);
			} catch {
				throw new ProcessStartError(
					"process_uncertain",
					"Process launch acknowledgement was lost; inspect or retry only the same processId",
				);
			}
			await this.readProcessPid(containerId, dir);
			await this.store.touch(record.id);
			const process = await this.peekProcess(scope, processId);
			if (!process) {
				throw new ProcessStartError(
					"process_uncertain",
					"Process launch outcome is unknown; reconcile the same processId",
				);
			}
			return process;
		});
	}

	private readonly resolveLaunch: SandboxManagerOptions["resolveLaunch"];
	private readonly protectedOperations: SandboxManagerOptions["protectedOperations"];

	private async actorCommand(
		record: SandboxRecord,
		command: string,
		options: RuntimeExecOptions,
	): Promise<{ command: string; options: RuntimeExecOptions }> {
		if (record.protectedLease) {
			if (!this.protectedOperations) {
				throw new PrivateProfileError("PROTECTION_UNAVAILABLE");
			}
			return await this.protectedOperations.prepareActor(
				record,
				command,
				options,
			);
		}
		return { command: this.withSecretEnv(command, options.env), options };
	}

	/** Read-only observation under the lifecycle lock; never refreshes activity or launch credentials. */
	public async inspect(
		scope: SandboxScope,
		options: SandboxInspectOptions = {},
	): Promise<SandboxInspection> {
		return await this.withLifecycleLock(scope, () =>
			inspectSandbox(scope, options, {
				store: this.store,
				runtime: this.runtime,
				peekProcess: (processScope, processId) =>
					this.peekProcess(processScope, processId),
			}),
		);
	}

	private readonly recordPlatformOperation: SandboxManagerOptions["recordPlatformOperation"];

	private recordProvisioningOutcome(
		kind: "sandbox_create" | "sandbox_restore",
		outcome: "success" | "failure",
	): void {
		try {
			this.recordPlatformOperation?.(kind, outcome);
		} catch {
			// Observability must never change sandbox behavior.
		}
	}
}

/** Convenience id generator for in-memory stores. */
export function generateSandboxId(): string {
	return randomUUID();
}

// One tab-separated line per process: id, pgid, started(ms), state, cmd(base64).
// The command is base64-encoded so a multi-line command can't break the row. The
// state is "running", "exited:<code>", or "dead" (gone without an exit code).
const listProcessesScript = (base: string): string => `base=${base}
[ -d "$base" ] || exit 0
for d in "$base"/*/; do
  [ -d "$d" ] || continue
  id=$(basename "$d")
  pgid=$(cat "$d/pgid" 2>/dev/null || echo "")
  started=$(cat "$d/started" 2>/dev/null || echo "")
  cmd=$(base64 "$d/cmd" 2>/dev/null | tr -d '\\n')
  if [ -f "$d/exit" ]; then
    st="exited:$(cat "$d/exit")"
  elif [ -n "$pgid" ] && kill -0 "$pgid" 2>/dev/null; then
    st="running"
  elif [ -f "$d/fingerprint" ]; then
    st="unknown"
  else
    st="dead"
  fi
  printf '%s\\t%s\\t%s\\t%s\\t%s\\n' "$id" "$pgid" "$started" "$st" "$cmd"
done`;

// Liveness is decided by the process GROUP, not the wrapper's exit file. A
// command that backgrounds or daemonizes itself (e.g. "node server.js &", or a
// double-forking daemon) returns from the foreground immediately, so the wrapper
// writes its `exit` file while the real worker keeps running — reparented, but
// still in the original setsid process group. So: gather every tracked pgid,
// then look for any non-zombie process still in one of those groups. The `exit`
// file is ignored here on purpose, and we read /proc rather than `kill -0 $pgid`
// (which only probes the wrapper pid and counts zombies as alive).
const hasLiveProcessScript = (base: string): string => `base=${base}
[ -d "$base" ] || exit 0
pgids=""
for d in "$base"/*/; do
  [ -d "$d" ] || continue
  pg=$(cat "$d/pgid" 2>/dev/null || echo "")
  [ -n "$pg" ] && pgids="$pgids $pg"
done
[ -n "$pgids" ] || exit 0
for s in /proc/[0-9]*/stat; do
  read -r line < "$s" 2>/dev/null || continue
  rest=\${line##*) }
  set -- $rest
  state=$1
  pgrp=$3
  [ "$state" = "Z" ] && continue
  for pg in $pgids; do
    [ "$pgrp" = "$pg" ] && { echo yes; exit 0; }
  done
done`;

function parseProcessLines(stdout: string): SandboxProcessInfo[] {
	return stdout
		.split("\n")
		.filter((line) => line.trim().length > 0)
		.map((line) => {
			const [id, pgid, started, state, cmdB64] = line.split("\t");
			const pid = Number.parseInt(pgid ?? "", 10);
			const startedMs = Number.parseInt(started ?? "", 10);
			let status: SandboxProcessInfo["status"] = "running";
			let exitCode: number | null = null;
			if (state?.startsWith("exited:")) {
				exitCode = Number.parseInt(state.slice("exited:".length), 10);
				status = exitCode === 0 ? "completed" : "failed";
			} else if (state === "unknown") {
				status = "unknown";
			} else if (state === "dead") {
				status = "failed";
			}
			return {
				id,
				pid: Number.isFinite(pid) && pid > 0 ? pid : null,
				command: cmdB64 ? Buffer.from(cmdB64, "base64").toString("utf8") : "",
				status,
				exitCode: Number.isFinite(exitCode) ? exitCode : null,
				startedAt: Number.isFinite(startedMs)
					? new Date(startedMs).toISOString()
					: new Date(0).toISOString(),
			} satisfies SandboxProcessInfo;
		});
}
/** Idle-sweeper settings a launch asks for, applied to new and reused records. */
function idleSettings(
	launch: SandboxLaunchOptions | undefined,
): Pick<SandboxRecord, "sleepAfterS" | "keepAlive"> {
	return {
		...(launch?.sleepAfterS === undefined
			? {}
			: { sleepAfterS: launch.sleepAfterS }),
		...(launch?.keepAlive === undefined ? {} : { keepAlive: launch.keepAlive }),
	};
}
// Kill every background process group and forget their records.
const killAllProcessesScript = (base: string): string => `base=${base}
[ -d "$base" ] || exit 0
for d in "$base"/*/; do
  [ -d "$d" ] || continue
  pg=$(cat "$d/pgid" 2>/dev/null || echo "")
  [ -n "$pg" ] && kill -KILL "-$pg" 2>/dev/null
  rm -rf "$d"
done
exit 0`;
function assertGenericExecutionScope(scope: SandboxScope): void {
	if (scope.externalId.startsWith(PRIVATE_EXECUTION_SANDBOX_PREFIX)) {
		throw new ExecutionAuthorityError("PRIVATE_EXECUTION_PURPOSE_REQUIRED");
	}
}

import type {
	SandboxLaunchOptions,
	SandboxCreationBinding,
	SandboxResourceRecord,
	SandboxStartCheck,
} from "@meetploy/shared";
/**
 * Provider abstraction for the sandbox runtime. SandboxManager owns all the
 * provider-agnostic orchestration (persistence, scoping, sessions, idle-suspend,
 * background-process bookkeeping); a SandboxRuntime performs the actual
 * container-level operations. The default runtime is Docker (DockerRuntime); a
 * hosted provider (e.g. "boat") implements the same interface so admins can swap
 * the execution backend without touching the control plane wire protocol.
 */

/** Lifecycle state of a runtime instance, normalized across providers. */
export type SandboxRuntimeState = "running" | "exited" | "missing";

/** Options for a single command run inside a sandbox instance. */
export interface RuntimeExecOptions {
	/** Working directory (absolute for Docker, provider-relative otherwise). */
	cwd?: string;
	/** Extra environment variables applied to this command only. */
	env?: Record<string, string>;
	/** Live output sink; receives stdout/stderr chunks as they arrive. */
	onOutput?: (chunk: string) => void;
	/** Hard timeout in milliseconds. */
	timeoutMs?: number;
}

/** Result of a completed command. */
export interface RuntimeExecResult {
	stdout: string;
	stderr: string;
	exitCode: number;
	/** True when the provider cut stdout or stderr short. */
	truncated?: boolean;
}

/**
 * A live handle over a running command's output. Modeled on the subset of the
 * Node ChildProcess surface SandboxManager consumes.
 *
 * Callers register every handler synchronously and register `onClose` last —
 * providers may treat `onClose` registration as the signal to begin streaming.
 */
export interface RuntimeExecStream {
	onStdout: (cb: (chunk: Buffer) => void) => void;
	onStderr: (cb: (chunk: Buffer) => void) => void;
	onClose: (cb: () => void) => void;
	onError: (cb: (error: Error) => void) => void;
	kill: (signal?: NodeJS.Signals | number) => void;
}

/** Everything a runtime needs to provision (or resume) a running instance. */
export interface RuntimeLaunchSpec
	extends Pick<
		SandboxLaunchOptions,
		| "template"
		| "templateSnapshotId"
		| "machineType"
		| "ttlSeconds"
		| "resources"
		| "capabilityProfile"
		| "resumeOnly"
	> {
	/** Stable ploy sandbox record id (Docker derives container/volume names). */
	id: string;
	/** Owning project id, for provider labels/scoping. */
	projectId: string;
	/** Trusted absolute lease deadline; provider-relative TTL must be re-clipped on every create/resume. */
	absoluteExpiresAt?: number;
	/** Restrictive internal allocation-only mode: no env, reuse, project bootstrap or naming mutation. */
	controllerBootstrapOnly?: boolean;
	/** Current signed admission + actual synchronous ALS lock fence at the provider use-site. */
	assertCreateAuthorized?: () => void;
	/**
	 * Fail if the provider refuses `machineType`. Without it, a resume whose disk
	 * does not fit the size keeps the current one, as builds rely on.
	 */
	requireMachineType?: boolean;
	/** Container image (Docker); hosted providers with fixed machines ignore it. */
	image: string;
	/** Named persistent volume (Docker); ignored by hosted providers. */
	volumeName: string;
	/** Environment injected into the instance at launch. */
	env: Record<string, string>;
	/** Network to attach to (Docker isolation); ignored otherwise. */
	network?: string;
	/** Drop capabilities / no-new-privileges (Docker isolation); ignored otherwise. */
	harden?: boolean;
	/**
	 * Handle of the prior instance for this sandbox, if any. Docker always
	 * recreates a fresh container against the volume and ignores this; hosted
	 * providers resume the prior instance so its filesystem survives.
	 */
	previousHandle?: string | null;
	/** Reconcile an unknown provider create before adopting any old handle. */
	creationPending?: boolean;
	/** The pending create was sent without a name; repeat it exactly like that. */
	creationUnnamed?: boolean;
	/** Persist a key/body/context binding before the actual provider create request. */
	reserveCreation?: (
		requestHash: string,
		binding?: SandboxCreationBinding,
		privateContext?: PrivateControllerCreationContext,
	) => Promise<string>;
	/** Persist the provider receipt before readiness polling or private initialization. */
	onAllocated?: (handle: string) => Promise<void>;
	/** Server-only certified native org ID for a genuinely admitted private bootstrap; never a public launch option. */
	privateNativeOrganizationId?: string;
	/** Host-only fresh INITIAL create intent; never a worker option or a recovery/recipe default. */
	freshInitialNoSnapshots?: true;
}

/**
 * Pluggable execution backend for sandboxes. Handles are opaque provider strings
 * (Docker: container id; Boat: sandbox id) persisted by SandboxManager as
 * `containerId`.
 */
export interface SandboxRuntime {
	/** Provider identifier, e.g. "docker" | "boat". */
	readonly name: string;
	/**
	 * True only when the provider applies `RuntimeLaunchSpec.ttlSeconds` as the
	 * instance's absolute lifetime on every create and resume. Workers may set a
	 * launch TTL only on such a runtime (`capabilities.launchTtlSeconds`); Docker
	 * has no lifetime and leaves this unset.
	 */
	readonly enforcesLaunchTtl?: boolean;
	/**
	 * True only when the provider gives the instance the size
	 * `RuntimeLaunchSpec.machineType` on every create and resume. Workers may ask
	 * for a size only on such a runtime; Docker has no machine sizes and leaves
	 * this unset.
	 */
	readonly appliesLaunchMachineType?: boolean;
	/** True only when `launch` never creates an instance with `resumeOnly`. */
	readonly enforcesResumeOnly?: boolean;
	/** True only when `destroy` can answer "erased", see there. */
	readonly confirmsErasure?: boolean;
	/** Metadata about the actual latest absolute-TTL provider request (not evidence of kernel enforcement). */
	absoluteLeaseReceipt?: (recordId: string) =>
		| {
				operation: "create" | "resume";
				requestedAt: number;
				expiresAt: number;
				ttlSeconds: number;
		  }
		| undefined;
	/**
	 * Working directory sandboxes run in. Used to resolve relative cwd/paths.
	 * Absolute for Docker (a mounted volume); provider-relative otherwise.
	 */
	readonly workdir: string;
	/**
	 * Directory for background-process bookkeeping (pgid, exit code, logs). Must
	 * be writable by the sandbox user; need not survive suspend/resume since a
	 * process cannot outlive its instance.
	 */
	readonly procDir: string;
	/**
	 * File holding short-lived secret env (see LaunchPreparation.secretEnv),
	 * sourced by every command. Must be writable via writeFile.
	 */
	readonly secretEnvFile: string;
	/** Whether the backend is reachable/usable right now (best-effort). */
	isAvailable: () => Promise<boolean>;
	/**
	 * Whether the provider would accept a new instance now, for `canStart()` of
	 * the worker binding only; a launch must never depend on it. Without it,
	 * `isAvailable` answers.
	 */
	checkStart?: (signal: AbortSignal) => Promise<RuntimeStartCheck>;
	/**
	 * What the provider recorded about an instance, for `resourceRecord()` of the
	 * worker binding only. Must never create or wake it. What is not known is left
	 * out; once `signal` aborts, it settles with what it has.
	 */
	resourceRecord?: (
		handle: string,
		signal: AbortSignal,
	) => Promise<SandboxResourceRecord>;
	/** Provision or resume a running instance; returns its opaque handle. */
	launch: (spec: RuntimeLaunchSpec) => Promise<string>;
	/** Current lifecycle state of a handle. */
	state: (handle: string) => Promise<SandboxRuntimeState>;
	/** Optional authoritative GET-only state lookup. Must never create, wake or poll readiness. */
	inspectState?: (handle: string) => Promise<SandboxInspectionState>;
	/** When the instance was last (re)started, for age-based recreation. */
	startedAt: (handle: string) => Promise<Date | null>;
	/** Run a command to completion. */
	exec: (
		handle: string,
		command: string,
		options?: RuntimeExecOptions,
	) => Promise<RuntimeExecResult>;
	/**
	 * Run a command and stream its output. `timeoutMs` lets providers enforce the
	 * limit server-side; SandboxManager also kills the stream once it elapses.
	 */
	execStream: (
		handle: string,
		command: string,
		options?: Pick<RuntimeExecOptions, "cwd" | "env" | "timeoutMs">,
	) => RuntimeExecStream;
	/** Launch a command detached from the request (returns once accepted). */
	execDetached: (
		handle: string,
		command: string,
		options?: Pick<RuntimeExecOptions, "cwd" | "env">,
	) => Promise<void>;
	/**
	 * Read a file through a provider API, if it has one; undefined means the
	 * caller should fall back to reading it with a command.
	 */
	readFile?: (handle: string, path: string) => Promise<string | undefined>;
	download?: (
		handle: string,
		path: string,
		signal?: AbortSignal,
		maxBytes?: number,
	) => Promise<ReadableStream<Uint8Array>>;
	/** Write a file inside the instance. */
	writeFile: (handle: string, path: string, content: string) => Promise<void>;
	/** Stop (suspend) an instance; its filesystem survives for a later launch. */
	stop: (handle: string) => Promise<void>;
	/**
	 * Request permanent destruction; some backends return at acceptance. Custody requires a completed destroyTracked receipt.
	 * "refused": the provider does not let Ploy delete it. The instance is stopped, and the refusal is recorded for `recordId`.
	 * "erased": only with `confirmErasure`, and only if the provider itself reported this erase as completed.
	 */
	destroy: (
		handle: string | null,
		volumeName: string,
		recordId: string,
		options?: { confirmErasure?: boolean },
		// eslint-disable-next-line @typescript-eslint/no-invalid-void-type -- most runtimes never refuse and return nothing
	) => Promise<void | "refused" | "erased">;
	/**
	 * When the provider first refused to delete an instance of this record, while
	 * that is still so. Answers from Ploy's own data, never from the provider.
	 */
	deletionRefusedSince?: (recordId: string) => Promise<Date | undefined>;
	/**
	 * Delete whatever an unanswered create for this record has produced since
	 * `since`. Implemented by providers that name machines on creation, so that
	 * one appearing even later is found by the orphan sweep.
	 */
	abandonCreation?: (recordId: string, since: Date) => Promise<void>;
	/** Custody cleanup: persist accepted background erase before polling; pending is not storage removal. */
	destroyTracked?: (
		handle: string,
		previous: RuntimeDeletionReceipt | undefined,
		persist: (receipt: RuntimeDeletionReceipt) => Promise<void>,
	) => Promise<RuntimeDeletionReceipt>;
}
/** `detail` is the real reason, for Ploy's own log; callers never get it. */
export type RuntimeStartCheck =
	| { canStart: true }
	| (Extract<SandboxStartCheck, { canStart: false }> & { detail: string });
/** Precise read-only evidence; coarse exited is deliberately not stopped. */
export type SandboxInspectionState =
	| "running"
	| "stopped"
	| "transitioning"
	| "missing"
	| "destroyed"
	| "unknown";
export interface RuntimeDeletionReceipt {
	provider: string;
	handle: string;
	operationId: string;
	acceptedAt: number;
	status: "pending" | "completed";
	completedAt?: number;
}
/** Private platform allocation context; never part of a worker request or an execution grant. */
export interface PrivateControllerCreationContext {
	provider: "boat";
	providerOrg: string;
	template: string;
	snapshotId: string;
	machineType: string;
	absoluteExpiresAt: number;
	requestedAt: number;
	ttlSeconds: number;
}

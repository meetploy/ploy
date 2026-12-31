import type {
	SandboxCapabilityProfile,
	SandboxMachineType,
} from "./sandbox-policy.js";

export const BUILD_SANDBOX_PREFIX = "ploy-build:";
// Same value as sandbox-core's PRIVATE_EXECUTION_SANDBOX_PREFIX.
const PRIVATE_EXECUTION_SANDBOX_ID_PREFIX = "_ploy:private-execution:v2:";

/** Platform-owned sandboxes (builds, private executions) hidden from customer listings. */
export function isPlatformSandboxId(externalId: string): boolean {
	return (
		externalId.startsWith(BUILD_SANDBOX_PREFIX) ||
		externalId.startsWith(PRIVATE_EXECUTION_SANDBOX_ID_PREFIX)
	);
}

/**
 * Public Sandbox API surface, modeled on Cloudflare's Sandbox SDK.
 * Shared between the injected worker runtime (sandbox-runtime), the
 * apps/sandbox control plane, and @meetploy/start.
 *
 * Only a subset of the Cloudflare API is implemented in the prototype.
 */

export interface ExecResult {
	stdout: string;
	stderr: string;
	exitCode: number;
	success: boolean;
	/** True when the provider cut stdout or stderr short. */
	truncated?: boolean;
}

export interface ExecOptions {
	/** Working directory inside the sandbox (default: the sandbox home dir) */
	cwd?: string;
	/** Extra environment variables for this command only */
	env?: Record<string, string>;
	/**
	 * Hard timeout in milliseconds. Capped at (and defaults to) the platform
	 * maximum of 10 minutes — it can only lower the limit, not raise it. Use a background
	 * process (startProcess) for work that needs longer.
	 */
	timeoutMs?: number;
}

export interface FileEntry {
	name: string;
	path: string;
	type: "file" | "directory";
	size?: number;
}

export interface GitCheckoutOptions {
	branch?: string;
	depth?: number;
	/** Directory to clone into, relative to the sandbox home dir */
	targetDir?: string;
	/**
	 * Access token for a private HTTPS repository (e.g. a GitHub token). Sent as
	 * an HTTP header for this clone only; never written to disk or to the
	 * repository's git config.
	 */
	token?: string;
}

/**
 * A background process started with startProcess(). The process keeps running in
 * the sandbox after the call returns; observe it later via getProcess /
 * getProcessLogs / streamProcessLogs, or stop it with killProcess.
 */
export interface SandboxProcessInfo {
	/** Process identifier, unique within the sandbox. */
	id: string;
	/** OS process group id inside the sandbox, or null if not captured yet. */
	pid: number | null;
	/** The command the process was started with. */
	command: string;
	/** "unknown" means launch outcome is uncertain; never blindly replay the command. */
	status: "running" | "completed" | "failed" | "unknown";
	/** Exit code once finished; null while still running. */
	exitCode: number | null;
	/** ISO timestamp of when the process was started. */
	startedAt: string;
}

/**
 * Client handle for a single sandbox instance. Returned by env.<binding>.get(id).
 *
 * If the sandbox does not become ready, an operation can reject with `code`
 * "sandbox_initialization_failed": the call ran no command, and the same call
 * may be sent again for the same sandbox.
 */
export interface SandboxClient {
	/** The user-supplied sandbox identifier. */
	readonly id: string;
	exec: (command: string, options?: ExecOptions) => Promise<ExecResult>;
	execStream: (
		command: string,
		options?: ExecOptions,
	) => Promise<ReadableStream<Uint8Array>>;
	writeFile: (path: string, content: string) => Promise<void>;
	readFile: (path: string) => Promise<{ content: string }>;
	deleteFile: (path: string) => Promise<void>;
	mkdir: (path: string, options?: { recursive?: boolean }) => Promise<void>;
	listFiles: (path: string) => Promise<FileEntry[]>;
	gitCheckout: (repoUrl: string, options?: GitCheckoutOptions) => Promise<void>;
	setEnvVars: (vars: Record<string, string>) => Promise<void>;
	/** Start a long-running command in the background; returns immediately. */
	startProcess: (
		command: string,
		options?: ProcessOptions,
	) => Promise<SandboxProcessInfo>;
	/** List the background processes started in this sandbox. */
	listProcesses: () => Promise<SandboxProcessInfo[]>;
	/** Look up a single background process by id, or null if unknown. */
	getProcess: (processId: string) => Promise<SandboxProcessInfo | null>;
	/** Read the accumulated output (stdout + stderr) of a background process. */
	getProcessLogs: (processId: string) => Promise<{ logs: string }>;
	/** Stream a background process's output live until it exits. */
	streamProcessLogs: (processId: string) => Promise<ReadableStream<Uint8Array>>;
	/** Terminate a background process and its child tree. */
	killProcess: (processId: string) => Promise<void>;
	createSession: (options?: SandboxSessionOptions) => Promise<SandboxSession>;
	destroy: () => Promise<void>;
	readonly capabilities?: SandboxInspectionCapabilities;
	/** Observe without creating, resuming, refreshing credentials or touching idle activity. */
	inspect: (options?: SandboxInspectOptions) => Promise<SandboxInspection>;
	/**
	 * What the provider recorded about this sandbox's machine: memory size, peak
	 * memory, commands killed for memory, last restart. Ask before `destroy()`:
	 * afterwards the machine is no longer known and the answer is `{}`. Launches,
	 * resumes and touches nothing, and no other call waits for it. Absent on a
	 * Ploy that does not know the question. Rejects if there is no answer: with
	 * `code` "unsupported" when the sandbox service is older, and "timeout" when
	 * it did not answer within 5 seconds.
	 */
	resourceRecord?: () => Promise<SandboxResourceRecord>;
	/**
	 * Stop the machine and keep its files, instead of waiting for the idle time.
	 * Never deletes anything; the next command starts it again. Everything that
	 * runs in it ends. `run` comes from `inspect({ run: true })`: any command, file
	 * operation or start since then makes it unfit, and the stop is refused.
	 * "accepted" does not mean stopped yet: `inspect()` says when it is. Absent on
	 * a Ploy that does not know it. Rejects with `code` "unsupported" when the
	 * sandbox service is older; then nothing was stopped.
	 */
	stop?: (options: SandboxStopOptions) => Promise<SandboxStopResult>;
	/**
	 * What became of the deletion that `destroy()` asked for, also days later:
	 * `destroy()` resolves even if the sandbox provider refuses to delete the
	 * machine. Answers from Ploy's own data; launches, resumes and touches nothing,
	 * and no other call waits for it. Absent on a Ploy that does not know the
	 * question. Rejects if there is no answer: with `code` "unsupported" when the
	 * sandbox service is older, and "timeout" when it did not answer within 5
	 * seconds.
	 */
	deletionState?: () => Promise<SandboxDeletionState>;
}

export interface SandboxSessionOptions {
	/** Working directory for commands run in this session. */
	cwd?: string;
	/** Environment variables scoped to this session. */
	env?: Record<string, string>;
}

/**
 * A persistent execution context within a sandbox. Commands and file
 * operations run with the session's working directory and environment, which
 * persist across calls. The filesystem is shared with the sandbox.
 */
export interface SandboxSession {
	readonly sessionId: string;
	exec: (command: string, options?: ExecOptions) => Promise<ExecResult>;
	execStream: (
		command: string,
		options?: ExecOptions,
	) => Promise<ReadableStream<Uint8Array>>;
	writeFile: (path: string, content: string) => Promise<void>;
	readFile: (path: string) => Promise<{ content: string }>;
	deleteFile: (path: string) => Promise<void>;
	mkdir: (path: string, options?: { recursive?: boolean }) => Promise<void>;
	listFiles: (path: string) => Promise<FileEntry[]>;
	gitCheckout: (repoUrl: string, options?: GitCheckoutOptions) => Promise<void>;
	setEnvVars: (vars: Record<string, string>) => Promise<void>;
	startProcess: (
		command: string,
		options?: ProcessOptions,
	) => Promise<SandboxProcessInfo>;
	listProcesses: () => Promise<SandboxProcessInfo[]>;
	getProcess: (processId: string) => Promise<SandboxProcessInfo | null>;
	getProcessLogs: (processId: string) => Promise<{ logs: string }>;
	streamProcessLogs: (processId: string) => Promise<ReadableStream<Uint8Array>>;
	killProcess: (processId: string) => Promise<void>;
}

// ---------------------------------------------------------------------------
// Control-plane wire protocol (runtime <-> apps/sandbox)
// ---------------------------------------------------------------------------

export type SandboxLifecycleStatus =
	| "provisioning"
	| "running"
	| "sleeping"
	| "stopped"
	| "destroyed";

/** Scope + lifecycle hints attached to every control-plane request. */
export interface SandboxScope {
	organizationId: string;
	projectId: string;
	deploymentId?: string;
	bindingName: string;
	/** The env.<binding>.get(id) id. */
	externalId: string;
}

export interface SandboxLaunchOptions {
	template?: string;
	templateSnapshotId?: string;
	machineType?: string;
	ttlSeconds?: number;
	resources?: { memoryMb: number; cpus: number; pids: number };
	image?: string;
	/** Trusted operator recipe only; customer worker launch options cannot set this. */
	capabilityProfile?: SandboxCapabilityProfile;
	launchPolicyKey?: string;
	/**
	 * Set by the project policy or an operator: go on with the existing machine in
	 * the size it has, or fail. Never create one, and leave the record as it was on
	 * failure.
	 */
	resumeOnly?: boolean;
	/** Set by an operator only: use the machine if it runs, else fail. Never start one. */
	requireRunning?: boolean;
	sleepAfterS?: number;
	keepAlive?: boolean;
	envVars?: Record<string, string>;
	/** AI binding access injected into the container. */
	aiUrl?: string;
	aiToken?: string;
}

export interface SandboxExecRequest {
	scope: SandboxScope;
	launch?: SandboxLaunchOptions;
	command: string;
	options?: ExecOptions;
	/** Run within a persistent session created via createSession. */
	sessionId?: string;
}

export interface SandboxFileWriteRequest {
	scope: SandboxScope;
	launch?: SandboxLaunchOptions;
	path: string;
	content: string;
	sessionId?: string;
}

export interface SandboxFileReadRequest {
	scope: SandboxScope;
	path: string;
	sessionId?: string;
	/** Applied if this read/delete/mkdir/list launches or resumes the sandbox. */
	launch?: SandboxLaunchOptions;
}
export interface SandboxInspectionCapabilities {
	readonly readOnlyInspection: true;
	/**
	 * True only when the platform knows that the sandbox provider enforces a
	 * per-launch TTL (Boat). Absent when the provider cannot, or while the
	 * sandbox service has not answered yet; a later invocation asks again.
	 * `get(id, { ttlSeconds })` sends the TTL either way, and a provider that
	 * cannot enforce it refuses the call.
	 */
	readonly launchTtlSeconds?: true;
	/**
	 * True only when the platform knows that the sandbox provider applies
	 * `machineType` (Boat). Absent otherwise, for example on Docker or while the
	 * platform does not know it yet. Read it again on each request instead of
	 * storing it. `get(id, { machineType })` sends the size either way, and a
	 * provider that cannot apply it refuses the call.
	 */
	readonly launchMachineType?: true;
}
/** Options of `get(id, options)`, applied when an action launches the sandbox. */
export interface SandboxGetOptions {
	/**
	 * Absolute lifetime of the sandbox VM in seconds if a call through this
	 * client launches or resumes it (any call except `inspect`,
	 * `resourceRecord`, `deletionState`, `stop` and `destroy`).
	 * Can only shorten the default: project recipe policies refuse values above
	 * their approved TTL. Does not change a sandbox that is already running.
	 * A provider that cannot enforce a TTL refuses every such call with status
	 * 400; only local development ignores the option there.
	 */
	ttlSeconds?: number;
	/**
	 * Machine size if a call through this client launches or resumes the sandbox:
	 * `small` (2 CPUs, 4 GB), `default` (4 CPUs, 8 GB) or `large` (8 CPUs, 16 GB).
	 * It belongs to the call, like `ttlSeconds`, and is not remembered: send it
	 * with every `get`. Without it, a project with a sandbox recipe gets `small`,
	 * also when a bigger sandbox is resumed; any other project gets the
	 * provider's default, and a resumed sandbox keeps its size. One from before
	 * the project's present recipe always keeps its size, and a resume that names
	 * another one fails. Does not change a sandbox that is already running.
	 *
	 * If the provider refuses the size, the launch or resume fails; no other size
	 * is used instead. A provider that cannot apply a size refuses every such
	 * call with status 400; only local development ignores the option there.
	 */
	machineType?: SandboxMachineType;
}
/** Answer of `canStart()`, at most 60 seconds old. */
export type SandboxStartCheck =
	| { canStart: true }
	| {
			canStart: false;
			/**
			 * "unreachable": the provider did not answer, or answered that it cannot
			 * serve this Ploy. "start_limit": its hourly or daily limit on sandbox
			 * starts is used up.
			 */
			reason: "unreachable" | "start_limit";
	  };
/**
 * Answer of `resourceRecord()`: what the sandbox provider recorded about the
 * sandbox's machine. Peak and kills cover the machine's whole life, not the
 * moment it was lost. A field that is not known is left out.
 */
export interface SandboxResourceRecord {
	/** Size of the machine's memory. */
	memoryBytes?: number;
	/**
	 * Highest memory use in the provider's samples, one every 30 seconds, so a
	 * short peak can be missing. A peak near `memoryBytes` makes memory a likely
	 * cause; a low one clears nothing. `null`: the provider has no sample.
	 */
	peakMemoryBytes?: number | null;
	/**
	 * Commands that the provider's own memory limit killed. 0 does not mean that
	 * memory was not the cause: as far as we know, the limit covers only the part
	 * of the machine where the provider starts commands. A process that moved to
	 * another control group is not counted, nor is one that the kernel killed
	 * there, nor a detached command on a machine without monitoring.
	 */
	memoryKills?: number;
	/**
	 * Last restart of the machine's system, `null` if there was none. `at` is in
	 * milliseconds since the epoch. `crashed`: its log ended without a shutdown.
	 * `false` includes a restart whose reason the provider does not know.
	 */
	lastRestart?: { at: number; crashed: boolean } | null;
}
export interface SandboxInspectOptions {
	processId?: string;
	/** Absolute path inside this sandbox; never a shell command. */
	markerPath?: string;
	/** Also return `run`, for `stop()`. */
	run?: boolean;
}
export interface SandboxStopOptions {
	/** `run` of the inspection that the decision to stop is based on. */
	run: string;
}
/** Answer of `stop()`. */
export interface SandboxStopResult {
	/**
	 * "accepted": the machine is stopping. "already_stopped": it was stopped
	 * before. "not_found": there is no such machine. "refused": nothing was
	 * stopped, because the sandbox was used or started since the inspection, or
	 * another change of it is under way. "unclear": no clear answer; it may stop
	 * or keep running, and then the idle time applies as always.
	 */
	outcome: "accepted" | "already_stopped" | "not_found" | "refused" | "unclear";
}
/**
 * "accepted": the provider took the deletion, or no longer has the machine. It
 * erases in the background, and Ploy does not record when that ends, so this
 * never says that the files are gone. "refused": a machine of this sandbox is
 * stopped, but the provider refused to delete it and its files; Ploy keeps
 * trying. "none": there was nothing to delete, or a private lease deals with it.
 */
export type SandboxDeletion = "accepted" | "refused" | "none";
/** Answer of `deletionState()`. */
export interface SandboxDeletionState {
	/**
	 * "refused" also if the sandbox was started again since. "accepted" only for a
	 * sandbox that was destroyed on request and is not in use again, also if it
	 * never had a machine. Only refusals that Ploy recorded are known.
	 */
	state: SandboxDeletion;
	/** With "refused": when the first refusal came, in milliseconds since the epoch. */
	refusedSince?: number;
}
export type SandboxInspectionState =
	| "running"
	| "stopped"
	| "transitioning"
	| "missing"
	| "destroyed"
	| "unknown";
export interface SandboxInspection {
	state: SandboxInspectionState;
	/** True only after an authoritative fully-stopped provider observation. */
	knownStopped: boolean;
	/** DB reservation evidence, independent from provider liveness. */
	reservation: "none" | "pending" | "allocated" | "destroyed";
	process: SandboxProcessInfo | null;
	/** null means unobserved, unsupported or inaccessible; false means definite absence. */
	markerPresent: boolean | null;
	/**
	 * Names what the sandbox is doing now, for `stop()`; no other meaning. Only if
	 * asked for, and only while the machine runs. Absent if this sandbox cannot be
	 * stopped, or if the sandbox service is older than `stop()`.
	 */
	run?: string;
}
export interface SandboxNamespace {
	readonly capabilities?: SandboxInspectionCapabilities;
	/**
	 * Whether the sandbox provider could start a sandbox now. Launches nothing,
	 * and no other call depends on the answer. Absent on a Ploy that does not
	 * know the question. Rejects if there is no answer: with `code`
	 * "unsupported" when the sandbox service is older, and "timeout" when it did
	 * not answer within 1750 ms.
	 */
	canStart?: () => Promise<SandboxStartCheck>;
	/**
	 * A call on the client starts the sandbox if needed. If the provider refuses
	 * that start, the call ran no command and can reject with `code` "capacity"
	 * (no room right now: wait up to a minute, then send the same call again) or
	 * "start_limit" (the hourly or daily limit is used up: give up for now, every
	 * try fails until it resets).
	 */
	get: (id: string, options?: SandboxGetOptions) => SandboxClient;
}

export interface SandboxInfo {
	id: string;
	externalId: string;
	status: SandboxLifecycleStatus;
}
export interface ProcessOptions extends ExecOptions {
	/** Stable caller-owned id. Reusing it ensures at-most-once launch while sandbox files survive. */
	processId?: string;
}
export interface SandboxProcessStartRequest extends SandboxExecRequest {
	options?: ProcessOptions;
}

/**
 * Sandbox Types
 * Ploy-compatible interface for the sandbox namespace binding. The binding is
 * exposed as env.<bindingName>; `.get(id)` returns a client scoped to one
 * long-lived, isolated execution sandbox.
 */

/**
 * Result of running a command inside a sandbox.
 */
export interface SandboxExecResult {
	stdout: string;
	stderr: string;
	exitCode: number;
	success: boolean;
}

/**
 * Options for running a command inside a sandbox.
 */
export interface SandboxExecOptions {
	cwd?: string;
	env?: Record<string, string>;
	timeoutMs?: number;
}

/**
 * A directory entry returned by listFiles().
 */
export interface SandboxFileEntry {
	name: string;
	path: string;
	type: "file" | "directory";
	size?: number;
}

/**
 * Options for cloning a repository into a sandbox.
 */
export interface SandboxGitCheckoutOptions {
	branch?: string;
	depth?: number;
	targetDir?: string;
}

/**
 * Options for creating a persistent session.
 */
export interface SandboxSessionOptions {
	cwd?: string;
	env?: Record<string, string>;
}

/**
 * A background process started with startProcess(). It keeps running in the
 * sandbox after the call returns; observe it later by id.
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
 * A persistent execution context within a sandbox. Commands and file operations
 * carry the session's working directory and environment across calls.
 */
export interface SandboxSession {
	readonly sessionId: string;
	exec: (
		command: string,
		options?: SandboxExecOptions,
	) => Promise<SandboxExecResult>;
	execStream: (
		command: string,
		options?: SandboxExecOptions,
	) => Promise<ReadableStream<Uint8Array>>;
	writeFile: (path: string, content: string) => Promise<void>;
	readFile: (path: string) => Promise<{ content: string }>;
	deleteFile: (path: string) => Promise<void>;
	mkdir: (path: string, options?: { recursive?: boolean }) => Promise<void>;
	listFiles: (path: string) => Promise<SandboxFileEntry[]>;
	gitCheckout: (
		repoUrl: string,
		options?: SandboxGitCheckoutOptions,
	) => Promise<void>;
	setEnvVars: (vars: Record<string, string>) => Promise<void>;
	startProcess: (
		command: string,
		options?: SandboxProcessOptions,
	) => Promise<SandboxProcessInfo>;
	listProcesses: () => Promise<SandboxProcessInfo[]>;
	getProcess: (processId: string) => Promise<SandboxProcessInfo | null>;
	getProcessLogs: (processId: string) => Promise<{ logs: string }>;
	streamProcessLogs: (processId: string) => Promise<ReadableStream<Uint8Array>>;
	killProcess: (processId: string) => Promise<void>;
}

/**
 * Client for a single sandbox instance, returned by env.<binding>.get(id). The
 * container is launched lazily on the first operation. If that fails, the
 * operation can reject with `code` "sandbox_initialization_failed": the sandbox
 * is not ready, the call ran no command, and the same call may be sent again for
 * the same sandbox.
 */
export interface SandboxClient {
	readonly id: string;
	readonly capabilities?: SandboxInspectionCapabilities;
	/** Non-waking observation; never launches, resumes or refreshes idle activity. */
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
	exec: (
		command: string,
		options?: SandboxExecOptions,
	) => Promise<SandboxExecResult>;
	execStream: (
		command: string,
		options?: SandboxExecOptions,
	) => Promise<ReadableStream<Uint8Array>>;
	writeFile: (path: string, content: string) => Promise<void>;
	readFile: (path: string) => Promise<{ content: string }>;
	deleteFile: (path: string) => Promise<void>;
	mkdir: (path: string, options?: { recursive?: boolean }) => Promise<void>;
	listFiles: (path: string) => Promise<SandboxFileEntry[]>;
	gitCheckout: (
		repoUrl: string,
		options?: SandboxGitCheckoutOptions,
	) => Promise<void>;
	setEnvVars: (vars: Record<string, string>) => Promise<void>;
	startProcess: (
		command: string,
		options?: SandboxProcessOptions,
	) => Promise<SandboxProcessInfo>;
	listProcesses: () => Promise<SandboxProcessInfo[]>;
	getProcess: (processId: string) => Promise<SandboxProcessInfo | null>;
	getProcessLogs: (processId: string) => Promise<{ logs: string }>;
	streamProcessLogs: (processId: string) => Promise<ReadableStream<Uint8Array>>;
	killProcess: (processId: string) => Promise<void>;
	createSession: (options?: SandboxSessionOptions) => Promise<SandboxSession>;
	destroy: () => Promise<void>;
}

/**
 * Namespace binding for sandboxes. `get(id)` resolves (and lazily launches) a
 * sandbox by id, returning a client scoped to it.
 */
export interface SandboxBinding {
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
export interface SandboxProcessOptions extends SandboxExecOptions {
	/** Stable caller-owned id. Reusing it ensures at-most-once launch while sandbox files survive. */
	processId?: string;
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
	machineType?: "small" | "default" | "large";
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
	/** Absolute path inside this sandbox, never a command. */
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
	knownStopped: boolean;
	reservation: "none" | "pending" | "allocated" | "destroyed";
	process: SandboxProcessInfo | null;
	markerPresent: boolean | null;
	/**
	 * Names what the sandbox is doing now, for `stop()`; no other meaning. Only if
	 * asked for, and only while the machine runs. Absent if this sandbox cannot be
	 * stopped, or if the sandbox service is older than `stop()`.
	 */
	run?: string;
}

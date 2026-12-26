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
 * container is launched lazily on the first operation.
 */
export interface SandboxClient {
	readonly id: string;
	readonly capabilities?: SandboxInspectionCapabilities;
	/** Non-waking observation; never launches, resumes or refreshes idle activity. */
	inspect: (options?: SandboxInspectOptions) => Promise<SandboxInspection>;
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
}
/** Options of `get(id, options)`, applied when an action launches the sandbox. */
export interface SandboxGetOptions {
	/**
	 * Absolute lifetime of the sandbox VM in seconds if a call through this
	 * client launches or resumes it (any call except `inspect` and `destroy`).
	 * Can only shorten the default: project recipe policies refuse values above
	 * their approved TTL. Does not change a sandbox that is already running.
	 * A provider that cannot enforce a TTL refuses every such call with status
	 * 400; only local development ignores the option there.
	 */
	ttlSeconds?: number;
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
export interface SandboxInspectOptions {
	processId?: string;
	/** Absolute path inside this sandbox, never a command. */
	markerPath?: string;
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
}

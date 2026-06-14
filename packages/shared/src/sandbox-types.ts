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
}

export interface ExecOptions {
	/** Working directory inside the sandbox (default: the sandbox home dir) */
	cwd?: string;
	/** Extra environment variables for this command only */
	env?: Record<string, string>;
	/** Hard timeout in milliseconds */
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
}

/**
 * Client handle for a single sandbox instance. Returned by getSandbox().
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
	createSession: (options?: SandboxSessionOptions) => Promise<SandboxSession>;
	destroy: () => Promise<void>;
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
}

/**
 * Opaque namespace handle injected as env.<bindingName>. Carries the binding
 * name so getSandbox() can scope requests; the worker resolves project/org from
 * its own request context server-side.
 */
export interface SandboxNamespace {
	readonly __ploySandboxBinding: string;
	readonly __ployServiceUrl: string;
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
	/** The getSandbox() id. */
	externalId: string;
}

export interface SandboxLaunchOptions {
	image?: string;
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
}

export interface SandboxInfo {
	id: string;
	externalId: string;
	status: SandboxLifecycleStatus;
}

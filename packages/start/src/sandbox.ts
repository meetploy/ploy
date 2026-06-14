/**
 * Ploy Sandboxes — public types for the sandbox namespace binding.
 *
 * Usage inside a worker:
 *
 * ```ts
 * const sandbox = env.Sandbox.get("my-sandbox-id");
 * const result = await sandbox.exec("soulforge run 'fix the bug'");
 * ```
 *
 * `env.Sandbox` is a namespace binding injected by the platform; `.get(id)`
 * returns a client scoped to one sandbox. The runtime implementation lives in
 * SANDBOX_RUNTIME_CODE (@meetploy/shared); these types describe its surface.
 * Only a subset of the Cloudflare Sandbox API is implemented today.
 */

export interface ExecResult {
	stdout: string;
	stderr: string;
	exitCode: number;
	success: boolean;
}

export interface ExecOptions {
	cwd?: string;
	env?: Record<string, string>;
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
	targetDir?: string;
}

export interface SandboxClient {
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
	cwd?: string;
	env?: Record<string, string>;
}

/**
 * A persistent execution context within a sandbox. Commands and file operations
 * carry the session's working directory and environment across calls. Mirrors
 * Cloudflare's createSession().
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
 * Namespace binding injected as env.<bindingName>. `get(id)` resolves (and
 * lazily launches) a sandbox by id, returning a client scoped to it.
 */
export interface SandboxNamespace {
	get: (id: string) => SandboxClient;
}

/**
 * Ploy Sandboxes — client surface modeled on Cloudflare's Sandbox SDK.
 *
 * Usage inside a worker:
 *
 * ```ts
 * import { getSandbox } from "@meetploy/start";
 *
 * const sandbox = getSandbox(env.Sandbox, "my-sandbox-id");
 * const result = await sandbox.exec("soulforge run 'fix the bug'");
 * ```
 *
 * `env.Sandbox` is a namespace binding injected by the platform; it carries the
 * project/organization scope so the control plane can resolve and bill the
 * sandbox. Only a subset of the Cloudflare API is implemented today.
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

interface SandboxScope {
	organizationId: string;
	projectId: string;
	deploymentId?: string;
	bindingName: string;
	externalId: string;
}

/**
 * Opaque namespace handle injected as env.<bindingName>. Internally it carries
 * the binding name, the in-worker service URL, and the resolved scope.
 */
export interface SandboxNamespace {
	readonly __ploySandboxBinding: string;
	readonly __ployServiceUrl: string;
	readonly __ployScope: {
		organizationId: string;
		projectId: string;
		deploymentId?: string;
	};
}

function endpoint(ns: SandboxNamespace, id: string, action: string): string {
	const base = ns.__ployServiceUrl.endsWith("/")
		? ns.__ployServiceUrl
		: `${ns.__ployServiceUrl}/`;
	return `${base}v1/sandboxes/${encodeURIComponent(id)}/${action}`;
}

async function call(
	ns: SandboxNamespace,
	id: string,
	action: string,
	body: Record<string, unknown>,
	scope: SandboxScope,
): Promise<Response> {
	const response = await fetch(endpoint(ns, id, action), {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ scope, ...body }),
	});
	if (!response.ok) {
		const text = await response.text();
		throw new Error(
			`Sandbox ${action} failed (status ${String(response.status)}): ${text || "no body"}`,
		);
	}
	return response;
}

/**
 * Shared exec/file methods used by both the sandbox client and a session. When
 * a sessionId is supplied it is attached to every request so the control plane
 * applies the session's working directory and environment.
 */
function buildMethods(
	ns: SandboxNamespace,
	id: string,
	scope: SandboxScope,
	sessionId?: string,
) {
	const withSession = (body: Record<string, unknown>) =>
		sessionId ? { ...body, sessionId } : body;

	return {
		async exec(command: string, options?: ExecOptions): Promise<ExecResult> {
			const response = await call(
				ns,
				id,
				"exec",
				withSession({ command, options }),
				scope,
			);
			return (await response.json()) as ExecResult;
		},
		async execStream(
			command: string,
			options?: ExecOptions,
		): Promise<ReadableStream<Uint8Array>> {
			const response = await call(
				ns,
				id,
				"exec-stream",
				withSession({ command, options }),
				scope,
			);
			if (!response.body) {
				throw new Error("Sandbox exec-stream response body was empty");
			}
			return response.body;
		},
		async writeFile(path: string, content: string): Promise<void> {
			await call(ns, id, "files/write", withSession({ path, content }), scope);
		},
		async readFile(path: string): Promise<{ content: string }> {
			const response = await call(
				ns,
				id,
				"files/read",
				withSession({ path }),
				scope,
			);
			return (await response.json()) as { content: string };
		},
		async deleteFile(path: string): Promise<void> {
			await call(ns, id, "files/delete", withSession({ path }), scope);
		},
		async mkdir(
			path: string,
			options?: { recursive?: boolean },
		): Promise<void> {
			await call(
				ns,
				id,
				"files/mkdir",
				withSession({ path, recursive: options?.recursive }),
				scope,
			);
		},
		async listFiles(path: string): Promise<FileEntry[]> {
			const response = await call(
				ns,
				id,
				"files/list",
				withSession({ path }),
				scope,
			);
			const data = (await response.json()) as { entries: FileEntry[] };
			return data.entries;
		},
		async gitCheckout(
			repoUrl: string,
			options?: GitCheckoutOptions,
		): Promise<void> {
			await call(
				ns,
				id,
				"git-checkout",
				withSession({ repoUrl, options }),
				scope,
			);
		},
		async setEnvVars(vars: Record<string, string>): Promise<void> {
			await call(ns, id, "env", withSession({ vars }), scope);
		},
	};
}

/**
 * Get or create a sandbox instance by id. Mirrors Cloudflare's
 * `getSandbox(env.Sandbox, id)`. The container is launched lazily on the first
 * operation.
 */
export function getSandbox(ns: SandboxNamespace, id: string): SandboxClient {
	const scope: SandboxScope = {
		organizationId: ns.__ployScope.organizationId,
		projectId: ns.__ployScope.projectId,
		deploymentId: ns.__ployScope.deploymentId,
		bindingName: ns.__ploySandboxBinding,
		externalId: id,
	};

	return {
		id,
		...buildMethods(ns, id, scope),
		async createSession(options) {
			const response = await call(ns, id, "sessions", { options }, scope);
			const { sessionId } = (await response.json()) as { sessionId: string };
			return { sessionId, ...buildMethods(ns, id, scope, sessionId) };
		},
		async destroy() {
			await call(ns, id, "destroy", {}, scope);
		},
	};
}

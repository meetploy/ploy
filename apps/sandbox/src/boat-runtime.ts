/**
 * Hosted "boat" sandbox runtime (https://docs.boat.dev). Implements the
 * SandboxRuntime interface against the Boat public API so admins can run
 * sandboxes on Boat's managed cloud computers instead of the default local Docker
 * backend. Selected via SANDBOX_PROVIDER=boat; requires BOAT_API_KEY.
 *
 * Provider notes vs. Docker:
 *  - No separate volume: a Boat sandbox is itself the persistent unit. stop()
 *    archives it and launch() resumes it, so the filesystem survives
 *    suspend/resume. destroy() permanently deletes it, snapshots included.
 *  - Synchronous commands are capped at 600s server-side, matching Ploy's
 *    platform-wide SANDBOX_MAX_EXEC_MS. Long-running work uses startProcess(),
 *    which runs as a Boat detached command.
 *  - Network isolation/hardening are the provider's responsibility, so the
 *    Docker-only network/harden launch fields are ignored, as is the image.
 *    Preinstalled tooling comes from an optional Boat template (a named
 *    snapshot, BOAT_TEMPLATE) instead; see boat-template.ts.
 *  - Sandboxes run customer code, so they never receive the Boat account's own
 *    environment (GitHub token, secrets, agent logins): every create and resume
 *    passes noEnv.
 */
import {
	BoatApi,
	Configuration,
	ResponseError,
	streamCommand,
	type CommandResponse,
	type CreateSandboxRequestTypeEnum,
	type Sandbox,
} from "@boatdev/sdk";
import { Agent, fetch as undiciFetch } from "undici";

import {
	defaultLogger,
	SANDBOX_MAX_EXEC_MS,
	shellQuote,
	type SandboxLogger,
} from "@meetploy/sandbox-core";

import type {
	RuntimeExecOptions,
	RuntimeExecResult,
	RuntimeExecStream,
	RuntimeLaunchSpec,
	SandboxRuntime,
	SandboxRuntimeState,
} from "@meetploy/sandbox-core";

const DEFAULT_BASE_PATH = "https://boat.dev/api/v1";
/** Boat's server-side cap on a synchronous command. */
const MAX_COMMAND_SECONDS = Math.min(600, SANDBOX_MAX_EXEC_MS / 1000);
const DEFAULT_READY_TIMEOUT_MS = 180_000;
const STOP_SETTLE_TIMEOUT_MS = 10_000;
const POLL_INTERVAL_MS = 1000;
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RUNNING_STATES: ReadonlySet<string> = new Set([
	"ready",
	"idle",
	"running",
]);
/** States from which a sandbox can't come back; launch provisions a new one. */
const DEAD_STATES: ReadonlySet<string> = new Set([
	"missing",
	"error",
	"cancelled",
]);
/** Boat's files API only accepts paths under the sandbox user's home. */
const HOME_DIR = "/home/user";

export interface BoatRuntimeOptions {
	logger?: SandboxLogger;
	/** Boat API key. Defaults to BOAT_API_KEY. */
	apiKey?: string;
	/** API base URL. Defaults to BOAT_BASE_URL or the public endpoint. */
	basePath?: string;
	/**
	 * Auto-archive TTL for created sandboxes. `null` disables Boat's auto-stop and
	 * lets Ploy's idle sweeper govern the lifecycle. Defaults to BOAT_TTL_SECONDS
	 * or null.
	 */
	ttlSeconds?: number | null;
	/** Machine size for new sandboxes. Defaults to BOAT_MACHINE_TYPE or Boat's default. */
	machineType?: CreateSandboxRequestTypeEnum;
	/**
	 * Named snapshot new sandboxes start from, for preinstalled tooling.
	 * Defaults to BOAT_TEMPLATE; unset starts from Boat's stock machine.
	 */
	template?: string;
	/** How long to wait for a sandbox to become ready after create/resume. */
	readyTimeoutMs?: number;
}

/**
 * Build the shell command sent to Boat: apply per-command env inline (Boat has no
 * per-command env param) and cd into the working directory. Boat's command `cwd`
 * param only accepts paths relative to the work directory and rejects absolute
 * ones (e.g. "/tmp"), so cwd is handled with `cd` — which accepts both — instead.
 */
function buildShellCommand(
	command: string,
	options?: Pick<RuntimeExecOptions, "cwd" | "env">,
): string {
	let cmd = command;
	const entries = options?.env ? Object.entries(options.env) : [];
	for (const [key] of entries) {
		// Keys are interpolated into the shell command unquoted.
		if (!ENV_KEY.test(key)) {
			throw new Error(`Invalid environment variable name: ${key}`);
		}
	}
	if (entries.length > 0) {
		const exports = entries
			.map(([key, value]) => `${key}=${shellQuote(value)}`)
			.join(" ");
		cmd = `env ${exports} sh -c ${shellQuote(cmd)}`;
	}
	const cwd = options?.cwd;
	if (cwd && cwd !== ".") {
		cmd = `cd ${shellQuote(cwd)} && ${cmd}`;
	}
	return cmd;
}

/**
 * Live command stream over Boat's NDJSON command stream. The command is started
 * lazily when onClose is registered (callers register it last); kill() aborts
 * the request.
 */
class BoatExecStream implements RuntimeExecStream {
	private stdoutCb?: (chunk: Buffer) => void;
	private stderrCb?: (chunk: Buffer) => void;
	private errorCb?: (error: Error) => void;
	private closeCb?: () => void;
	private finished = false;
	private readonly abort = new AbortController();

	constructor(
		private readonly api: BoatApi,
		private readonly sandboxId: string,
		private readonly command: string,
		private readonly timeoutSeconds: number,
	) {}

	onStdout(cb: (chunk: Buffer) => void): void {
		this.stdoutCb = cb;
	}

	onStderr(cb: (chunk: Buffer) => void): void {
		this.stderrCb = cb;
	}

	onError(cb: (error: Error) => void): void {
		this.errorCb = cb;
	}

	onClose(cb: () => void): void {
		this.closeCb = cb;
		void this.start();
	}

	kill(): void {
		this.abort.abort();
		this.close();
	}

	private async start(): Promise<void> {
		try {
			for await (const frame of streamCommand(
				this.api,
				this.sandboxId,
				this.command,
				{ timeoutSeconds: this.timeoutSeconds, signal: this.abort.signal },
			)) {
				if (this.finished) {
					return;
				}
				if (frame.type === "stdout" && frame.data) {
					this.stdoutCb?.(Buffer.from(frame.data));
				} else if (frame.type === "stderr" && frame.data) {
					this.stderrCb?.(Buffer.from(frame.data));
				} else if (frame.type === "error") {
					throw new Error(
						`boat command stream failed: ${frame.message ?? frame.error ?? "unknown error"}`,
					);
				}
			}
			this.close();
		} catch (error) {
			if (this.finished) {
				return;
			}
			this.finished = true;
			this.errorCb?.(error instanceof Error ? error : new Error(String(error)));
		}
	}

	private close(): void {
		if (this.finished) {
			return;
		}
		this.finished = true;
		this.closeCb?.();
	}
}

type BoatState = Sandbox["state"] | "missing";

const PRIVATE_HOST_SUFFIXES = [".local", ".internal", ".svc", ".lan", ".home"];
const PRIVATE_IPV4 =
	/^(10|127)\.|^192\.168\.|^169\.254\.|^172\.(1[6-9]|2\d|3[01])\./;

/**
 * Whether a URL is only reachable inside the control plane's own network (a
 * compose service name, a cluster-local name, a private IP). Boat machines run
 * on the public internet, so URLs injected into them, such as the AI gateway,
 * must be publicly reachable.
 */
export function isPrivateUrl(url: string): boolean {
	let hostname: string;
	try {
		hostname = new URL(url).hostname.toLowerCase();
	} catch {
		return true;
	}
	if (hostname.startsWith("[")) {
		return /^\[(::1|f[cd]|fe80)/.test(hostname);
	}
	return (
		hostname === "localhost" ||
		!hostname.includes(".") ||
		PRIVATE_HOST_SUFFIXES.some((suffix) => hostname.endsWith(suffix)) ||
		PRIVATE_IPV4.test(hostname)
	);
}

/**
 * A synchronous Boat command only responds once it finishes, and a streamed one
 * can go quiet for minutes; undici's default 300s header/body timeouts would
 * abort both well before the 10-minute command cap. Boat enforces the cap
 * server-side, so the client waits indefinitely.
 */
const boatDispatcher = new Agent({ headersTimeout: 0, bodyTimeout: 0 });
const boatFetch = ((input: string, init?: RequestInit) =>
	undiciFetch(input, {
		...(init as Parameters<typeof undiciFetch>[1]),
		dispatcher: boatDispatcher,
	})) as unknown as typeof fetch;

/** Boat API client from explicit options or the BOAT_* environment. */
export function createBoatApi(
	options: Pick<BoatRuntimeOptions, "apiKey" | "basePath"> = {},
): BoatApi {
	const apiKey = options.apiKey ?? process.env.BOAT_API_KEY;
	if (!apiKey) {
		throw new Error(
			"SANDBOX_PROVIDER=boat requires BOAT_API_KEY to be set (get one from the Boat dashboard).",
		);
	}
	return new BoatApi(
		new Configuration({
			// Compose passes unset optional vars as empty strings; treat those as unset.
			basePath:
				options.basePath || process.env.BOAT_BASE_URL || DEFAULT_BASE_PATH,
			accessToken: apiKey,
			fetchApi: boatFetch,
		}),
	);
}

async function getBoatState(api: BoatApi, handle: string): Promise<BoatState> {
	// Records created by another provider (e.g. a Docker container id from
	// before switching to boat) aren't Boat sandboxes; provision afresh.
	if (!isBoatId(handle)) {
		return "missing";
	}
	try {
		const info = await api.get({ sandboxId: handle });
		return info.sandbox.state;
	} catch (error) {
		if (isNotFound(error)) {
			return "missing";
		}
		throw error;
	}
}

/** Poll until the sandbox reaches one of `targets`; fails on a dead state. */
export async function waitForBoatState(
	api: BoatApi,
	handle: string,
	targets: ReadonlySet<string> = RUNNING_STATES,
	timeoutMs = DEFAULT_READY_TIMEOUT_MS,
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const state = await getBoatState(api, handle);
		if (targets.has(state)) {
			return;
		}
		if (DEAD_STATES.has(state)) {
			throw new Error(`Boat sandbox ${handle} entered state ${state}`);
		}
		if (Date.now() > deadline) {
			throw new Error(
				`Timed out waiting for Boat sandbox ${handle} (state ${state})`,
			);
		}
		await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
	}
}

export class BoatRuntime implements SandboxRuntime {
	readonly name = "boat";
	// Boat command cwd + file paths are relative to the sandbox work directory.
	readonly workdir = ".";
	// Boat runs commands as a non-root user, so /var/run isn't writable; keep
	// process bookkeeping under a user-writable tmp dir that isn't snapshotted.
	readonly procDir = "/tmp/ploy-proc";
	private readonly api: BoatApi;
	private readonly logger: SandboxLogger;
	private readonly ttlSeconds: number | null;
	private readonly machineType?: CreateSandboxRequestTypeEnum;
	private readonly template?: string;
	private readonly readyTimeoutMs: number;

	constructor(options: BoatRuntimeOptions = {}) {
		this.logger = options.logger ?? defaultLogger;
		this.api = createBoatApi(options);
		this.ttlSeconds =
			options.ttlSeconds ??
			(process.env.BOAT_TTL_SECONDS
				? Number(process.env.BOAT_TTL_SECONDS)
				: null);
		this.machineType =
			options.machineType ??
			((process.env.BOAT_MACHINE_TYPE || undefined) as
				| CreateSandboxRequestTypeEnum
				| undefined);
		this.template =
			options.template ?? (process.env.BOAT_TEMPLATE || undefined);
		this.readyTimeoutMs = options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
	}

	async isAvailable(): Promise<boolean> {
		try {
			await this.api.limits();
			return true;
		} catch (error) {
			this.logger.warn("Boat provider not reachable", {
				error: error instanceof Error ? error.message : String(error),
			});
			return false;
		}
	}

	async launch(spec: RuntimeLaunchSpec): Promise<string> {
		const prev = spec.previousHandle;
		if (prev) {
			const state = await this.boatState(prev);
			if (RUNNING_STATES.has(state)) {
				return prev;
			}
			if (state === "archiving" || state === "archived") {
				// Resuming mid-archive cancels the stop and keeps the old machine with
				// its original env, so let the archive finish first. Resuming from
				// archived re-injects env, refreshing short-lived values (AI token).
				if (state === "archiving") {
					await this.waitFor(prev, new Set(["archived"]));
				}
				await this.api.resume({
					sandboxId: prev,
					resumeRequest: { env: spec.env, noEnv: true },
				});
				await this.waitFor(prev, RUNNING_STATES);
				return prev;
			}
			if (!DEAD_STATES.has(state)) {
				// Starting, or a state this runtime doesn't know: never replace a
				// sandbox that may still hold the filesystem, wait for it instead.
				await this.waitFor(prev, RUNNING_STATES);
				return prev;
			}
		}
		const created = await this.api.create({
			createSandboxRequest: {
				ttlSeconds: this.ttlSeconds,
				env: spec.env,
				noEnv: true,
				type: this.machineType,
				from: this.template,
			},
		});
		const sandboxId = created.sandbox.id;
		await this.waitFor(sandboxId, RUNNING_STATES);
		this.logger.info("Boat sandbox launched", {
			sandboxId,
			id: spec.id,
			template: this.template,
		});
		return sandboxId;
	}

	async state(handle: string): Promise<SandboxRuntimeState> {
		const state = await this.boatState(handle);
		if (RUNNING_STATES.has(state)) {
			return "running";
		}
		if (DEAD_STATES.has(state)) {
			return "missing";
		}
		// Starting/archiving/archived → (re)launch, which resumes or waits it out.
		return "exited";
	}

	private boatState(handle: string): Promise<BoatState> {
		return getBoatState(this.api, handle);
	}

	private waitFor(handle: string, targets: ReadonlySet<string>): Promise<void> {
		return waitForBoatState(this.api, handle, targets, this.readyTimeoutMs);
	}

	async startedAt(handle: string): Promise<Date | null> {
		try {
			const info = await this.api.get({ sandboxId: handle });
			return info.sandbox.updatedAt ?? info.sandbox.createdAt ?? null;
		} catch {
			return null;
		}
	}

	async exec(
		handle: string,
		command: string,
		options?: RuntimeExecOptions,
	): Promise<RuntimeExecResult> {
		if (options?.onOutput) {
			return await this.execStreaming(
				handle,
				command,
				options.onOutput,
				options,
			);
		}
		const res = await this.command(handle, command, options);
		return {
			stdout: res.stdout,
			stderr: res.stderr,
			exitCode: res.timedOut ? 124 : (res.exitCode ?? (res.success ? 0 : 1)),
		};
	}

	/** Run to completion over Boat's command stream, forwarding output live. */
	private async execStreaming(
		handle: string,
		command: string,
		onOutput: (chunk: string) => void,
		options: RuntimeExecOptions,
	): Promise<RuntimeExecResult> {
		let stdout = "";
		let stderr = "";
		for await (const frame of streamCommand(
			this.api,
			handle,
			buildShellCommand(command, options),
			{ timeoutSeconds: commandTimeoutSeconds(options.timeoutMs) },
		)) {
			if (frame.type === "stdout" && frame.data) {
				stdout += frame.data;
				onOutput(frame.data);
			} else if (frame.type === "stderr" && frame.data) {
				stderr += frame.data;
				onOutput(frame.data);
			} else if (frame.type === "exit") {
				return {
					stdout,
					stderr,
					exitCode: frame.timedOut
						? 124
						: (frame.exitCode ?? (frame.success ? 0 : 1)),
				};
			} else if (frame.type === "error") {
				throw new Error(
					`boat command failed: ${frame.message ?? frame.error ?? "unknown error"}`,
				);
			}
		}
		throw new Error("boat command stream ended without an exit frame");
	}

	execStream(
		handle: string,
		command: string,
		options?: Pick<RuntimeExecOptions, "cwd" | "env" | "timeoutMs">,
	): RuntimeExecStream {
		return new BoatExecStream(
			this.api,
			handle,
			buildShellCommand(command, options),
			commandTimeoutSeconds(options?.timeoutMs),
		);
	}

	async execDetached(
		handle: string,
		command: string,
		options?: Pick<RuntimeExecOptions, "cwd" | "env">,
	): Promise<void> {
		await this.api.command({
			sandboxId: handle,
			commandRequest: {
				command: buildShellCommand(command, options),
				detached: true,
			},
		});
	}

	async writeFile(
		handle: string,
		path: string,
		content: string,
	): Promise<void> {
		// Boat's files API only accepts paths that resolve under the user's home.
		// Use it for those; anything else (e.g. process bookkeeping under /tmp) is
		// written via a shell command, base64-encoding the content so arbitrary
		// bytes and quoting survive.
		if (!path.startsWith("/") || path.startsWith(`${HOME_DIR}/`)) {
			await this.api.writeFile({
				sandboxId: handle,
				fileWriteRequest: { path, content, encoding: "utf8" },
			});
			return;
		}
		const b64 = Buffer.from(content, "utf8").toString("base64");
		const slash = path.lastIndexOf("/");
		const dir = slash > 0 ? path.slice(0, slash) : "";
		const mkdir = dir ? `mkdir -p ${shellQuote(dir)} && ` : "";
		const script = `${mkdir}printf %s ${shellQuote(b64)} | base64 -d > ${shellQuote(path)}`;
		const res = await this.command(handle, script, { timeoutMs: 30_000 });
		if (!res.success) {
			throw new Error(`boat writeFile failed: ${res.stderr}`);
		}
	}

	async stop(handle: string): Promise<void> {
		if (!isBoatId(handle)) {
			return;
		}
		await this.api.stop({ sandboxId: handle });
		// Boat keeps reporting the sandbox as ready for a moment after accepting the
		// stop; wait for it to leave that state so the next launch() resumes it
		// instead of reusing a machine that is about to be archived.
		const deadline = Date.now() + STOP_SETTLE_TIMEOUT_MS;
		while (
			Date.now() < deadline &&
			RUNNING_STATES.has(await this.boatState(handle))
		) {
			await new Promise((resolve) => setTimeout(resolve, 250));
		}
	}

	async destroy(handle: string | null): Promise<void> {
		if (!handle || !isBoatId(handle)) {
			return;
		}
		// Permanent deletion: the machine, its snapshots and content are erased in
		// the background. Unlike stop(), nothing is retained for a later resume.
		try {
			await this.api.deleteSandbox({
				sandboxId: handle,
				xAsciiConfirmDelete: handle,
			});
		} catch (error) {
			if (!isNotFound(error)) {
				throw error;
			}
		}
	}

	private async command(
		handle: string,
		command: string,
		options?: RuntimeExecOptions,
	): Promise<CommandResponse> {
		const res = await this.api.command({
			sandboxId: handle,
			commandRequest: {
				command: buildShellCommand(command, options),
				timeoutSeconds: commandTimeoutSeconds(options?.timeoutMs),
			},
		});
		if (!("stdout" in res)) {
			throw new Error("boat command returned a detached response");
		}
		return res;
	}
}

/** Clamp a millisecond timeout to Boat's command window (default: the max). */
function commandTimeoutSeconds(timeoutMs?: number): number {
	if (!timeoutMs || timeoutMs <= 0) {
		return MAX_COMMAND_SECONDS;
	}
	return Math.max(
		1,
		Math.min(MAX_COMMAND_SECONDS, Math.ceil(timeoutMs / 1000)),
	);
}

function isBoatId(handle: string): boolean {
	return handle.startsWith("bx_");
}

function isNotFound(error: unknown): boolean {
	return error instanceof ResponseError && error.response.status === 404;
}

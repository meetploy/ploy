/**
 * Hosted "box" sandbox runtime (https://docs.ascii.dev/box). Implements the
 * SandboxRuntime interface against the Box public API so admins can run sandboxes
 * on Box's managed cloud computers instead of the default local Docker backend.
 * Selected via SANDBOX_PROVIDER=box; requires BOX_API_KEY.
 *
 * Provider notes vs. Docker:
 *  - No separate volume: a Box is itself the persistent unit. stop() archives it
 *    and launch() resumes it, so the filesystem survives suspend/resume.
 *  - Commands are synchronous and capped at 60s. Long-running work must use
 *    startProcess() (detached), not exec(). Command streaming is emulated: the
 *    full output is emitted once the command completes.
 *  - Network isolation/hardening are the provider's responsibility, so the
 *    Docker-only network/harden launch fields are ignored.
 *  - Per-box env is fixed at create time; a resumed box keeps its original env.
 */
import {
	BoxApi,
	Configuration,
	ResponseError,
	waitUntilReady,
	type Box,
	type CommandResponse,
} from "@asciidev/box-sdk";

import {
	defaultLogger,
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

const DEFAULT_BASE_PATH = "https://ascii.dev/api/box/v1";
/** Box commands are capped at 60s server-side. */
const MAX_COMMAND_SECONDS = 60;
const DEFAULT_READY_TIMEOUT_MS = 180_000;

export interface BoxRuntimeOptions {
	logger?: SandboxLogger;
	/** Box API key. Defaults to BOX_API_KEY. */
	apiKey?: string;
	/** API base URL. Defaults to BOX_BASE_URL or the public endpoint. */
	basePath?: string;
	/**
	 * Auto-archive TTL for created boxes. `null` disables Box's auto-stop and
	 * lets Ploy's idle sweeper govern the lifecycle. Defaults to BOX_TTL_SECONDS
	 * or null.
	 */
	ttlSeconds?: number | null;
	/** How long to wait for a box to become ready after create/resume. */
	readyTimeoutMs?: number;
}

/**
 * Build the shell command sent to Box: apply per-command env inline (Box has no
 * per-command env param) and cd into the working directory. Box's command `cwd`
 * param only accepts paths relative to the work directory and rejects absolute
 * ones (e.g. "/tmp"), so cwd is handled with `cd` — which accepts both — instead.
 */
function buildShellCommand(
	command: string,
	options?: Pick<RuntimeExecOptions, "cwd" | "env">,
): string {
	let cmd = command;
	const entries = options?.env ? Object.entries(options.env) : [];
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
 * Emulated command stream: Box has no streaming command API, so this runs the
 * command and emits its full stdout/stderr once it completes, then closes. The
 * command is started lazily when onClose is registered (callers register it last).
 */
class BoxExecStream implements RuntimeExecStream {
	private stdoutCb?: (chunk: Buffer) => void;
	private stderrCb?: (chunk: Buffer) => void;
	private errorCb?: (error: Error) => void;
	private closeCb?: () => void;
	private finished = false;

	constructor(private readonly run: () => Promise<CommandResponse>) {}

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
		this.start();
	}

	kill(): void {
		// The in-flight command can't be cancelled; just close the stream. Its
		// eventual result is ignored (see start()).
		this.close();
	}

	private start(): void {
		this.run()
			.then((res) => {
				if (this.finished) {
					return;
				}
				if (res.stdout) {
					this.stdoutCb?.(Buffer.from(res.stdout));
				}
				if (res.stderr) {
					this.stderrCb?.(Buffer.from(res.stderr));
				}
				this.close();
			})
			.catch((error: unknown) => {
				if (this.finished) {
					return;
				}
				this.finished = true;
				this.errorCb?.(
					error instanceof Error ? error : new Error(String(error)),
				);
			});
	}

	private close(): void {
		if (this.finished) {
			return;
		}
		this.finished = true;
		this.closeCb?.();
	}
}

export class BoxRuntime implements SandboxRuntime {
	readonly name = "box";
	// Box command cwd + file paths are relative to the box work directory.
	readonly workdir = ".";
	// Box runs commands as a non-root user, so /var/run isn't writable; keep
	// process bookkeeping under a user-writable tmp dir.
	readonly procDir = "/tmp/ploy-proc";
	private readonly api: BoxApi;
	private readonly logger: SandboxLogger;
	private readonly ttlSeconds: number | null;
	private readonly readyTimeoutMs: number;

	constructor(options: BoxRuntimeOptions = {}) {
		const apiKey = options.apiKey ?? process.env.BOX_API_KEY;
		if (!apiKey) {
			throw new Error(
				"SANDBOX_PROVIDER=box requires BOX_API_KEY to be set (get one from the Box dashboard).",
			);
		}
		this.logger = options.logger ?? defaultLogger;
		this.api = new BoxApi(
			new Configuration({
				basePath:
					options.basePath ?? process.env.BOX_BASE_URL ?? DEFAULT_BASE_PATH,
				accessToken: apiKey,
			}),
		);
		this.ttlSeconds =
			options.ttlSeconds ??
			(process.env.BOX_TTL_SECONDS
				? Number(process.env.BOX_TTL_SECONDS)
				: null);
		this.readyTimeoutMs = options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
	}

	async isAvailable(): Promise<boolean> {
		try {
			await this.api.limits();
			return true;
		} catch (error) {
			this.logger.warn("Box provider not reachable", {
				error: error instanceof Error ? error.message : String(error),
			});
			return false;
		}
	}

	async launch(spec: RuntimeLaunchSpec): Promise<string> {
		const prev = spec.previousHandle;
		if (prev) {
			const state = await this.state(prev);
			if (state === "running") {
				return prev;
			}
			if (state === "exited") {
				await this.api.resume({ boxId: prev, resumeRequest: {} });
				await waitUntilReady(this.api, prev, {
					timeoutMs: this.readyTimeoutMs,
				});
				return prev;
			}
			// "missing" → the box is gone; provision a fresh one below.
		}
		const created = await this.api.create({
			createBoxRequest: {
				ttlSeconds: this.ttlSeconds,
				env: spec.env,
			},
		});
		const boxId = created.box.id;
		await waitUntilReady(this.api, boxId, { timeoutMs: this.readyTimeoutMs });
		this.logger.info("Box launched", { boxId, sandboxId: spec.id });
		return boxId;
	}

	async state(handle: string): Promise<SandboxRuntimeState> {
		try {
			const info = await this.api.get({ boxId: handle });
			return mapBoxState(info.box.state);
		} catch (error) {
			if (isNotFound(error)) {
				return "missing";
			}
			throw error;
		}
	}

	async startedAt(handle: string): Promise<Date | null> {
		try {
			const info = await this.api.get({ boxId: handle });
			return info.box.updatedAt ?? info.box.createdAt ?? null;
		} catch {
			return null;
		}
	}

	async exec(
		handle: string,
		command: string,
		options?: RuntimeExecOptions,
	): Promise<RuntimeExecResult> {
		const res = await this.command(handle, command, options);
		if (options?.onOutput) {
			if (res.stdout) {
				options.onOutput(res.stdout);
			}
			if (res.stderr) {
				options.onOutput(res.stderr);
			}
		}
		return {
			stdout: res.stdout,
			stderr: res.stderr,
			exitCode: res.exitCode ?? (res.success ? 0 : 1),
		};
	}

	execStream(
		handle: string,
		command: string,
		options?: Pick<RuntimeExecOptions, "cwd" | "env">,
	): RuntimeExecStream {
		return new BoxExecStream(() => this.command(handle, command, options));
	}

	async execDetached(
		handle: string,
		command: string,
		options?: Pick<RuntimeExecOptions, "cwd" | "env">,
	): Promise<void> {
		// Box commands are synchronous; background the process so the box's shell
		// returns immediately while the work keeps running inside the box.
		const detached = `nohup sh -c ${shellQuote(buildShellCommand(command, options))} >/dev/null 2>&1 &`;
		await this.api.command({
			boxId: handle,
			commandRequest: {
				command: detached,
				timeoutSeconds: 10,
			},
		});
	}

	async writeFile(
		handle: string,
		path: string,
		content: string,
	): Promise<void> {
		// Box's writeFile API only accepts work-dir-relative paths. Use it for
		// those; for absolute paths (e.g. process bookkeeping under /var/run) write
		// via a shell command, base64-encoding the content so arbitrary bytes and
		// quoting survive.
		if (!path.startsWith("/")) {
			await this.api.writeFile({
				boxId: handle,
				fileWriteRequest: { path, content, encoding: "utf8" },
			});
			return;
		}
		const b64 = Buffer.from(content, "utf8").toString("base64");
		const slash = path.lastIndexOf("/");
		const dir = slash > 0 ? path.slice(0, slash) : "";
		const mkdir = dir ? `mkdir -p ${shellQuote(dir)} && ` : "";
		const script = `${mkdir}printf %s ${shellQuote(b64)} | base64 -d > ${shellQuote(path)}`;
		const res = await this.api.command({
			boxId: handle,
			commandRequest: { command: script, timeoutSeconds: 30 },
		});
		if (!res.success) {
			throw new Error(`box writeFile failed: ${res.stderr}`);
		}
	}

	async stop(handle: string): Promise<void> {
		await this.api.stop({ boxId: handle });
	}

	async destroy(handle: string | null): Promise<void> {
		if (!handle) {
			return;
		}
		try {
			await this.api.remove({ boxId: handle });
			return;
		} catch (error) {
			if (isNotFound(error)) {
				return;
			}
			// Box refuses to hard-delete a box with no recent snapshot (a data-safety
			// guard). Fall back to archiving it, which releases the running machine;
			// it can be deleted later once a snapshot exists.
			this.logger.warn("Box delete refused; archiving instead", {
				boxId: handle,
				error: error instanceof Error ? error.message : String(error),
			});
		}
		try {
			await this.api.stop({ boxId: handle });
		} catch (error) {
			if (!isNotFound(error)) {
				throw error;
			}
		}
	}

	private command(
		handle: string,
		command: string,
		options?: RuntimeExecOptions,
	): Promise<CommandResponse> {
		return this.api.command({
			boxId: handle,
			commandRequest: {
				command: buildShellCommand(command, options),
				timeoutSeconds: commandTimeoutSeconds(options?.timeoutMs),
			},
		});
	}
}

/** Clamp a millisecond timeout to Box's 1–60s command window (default 60s). */
function commandTimeoutSeconds(timeoutMs?: number): number {
	if (!timeoutMs || timeoutMs <= 0) {
		return MAX_COMMAND_SECONDS;
	}
	return Math.max(
		1,
		Math.min(MAX_COMMAND_SECONDS, Math.ceil(timeoutMs / 1000)),
	);
}

function mapBoxState(state: Box["state"]): SandboxRuntimeState {
	switch (state) {
		case "ready":
		case "idle":
		case "running":
			return "running";
		case "error":
			// Unrecoverable: provision a fresh box rather than resume.
			return "missing";
		default:
			// init/provisioning/provisioned/cloning/archiving/archived → (re)launch,
			// which resumes an archived box or waits out a transitional one.
			return "exited";
	}
}

function isNotFound(error: unknown): boolean {
	return error instanceof ResponseError && error.response.status === 404;
}

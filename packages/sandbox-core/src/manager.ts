import { randomUUID } from "node:crypto";

import {
	containerState,
	createVolume,
	execInContainer,
	removeContainer,
	removeVolume,
	runContainer,
	SANDBOX_WORKDIR,
	shellQuote,
	spawnDockerExec,
	stopContainer,
	writeFileInContainer,
} from "./docker.js";
import { DEFAULT_IMAGE } from "./image.js";
import { defaultLogger, type SandboxLogger } from "./log.js";

import type {
	ExecOptions,
	ExecResult,
	FileEntry,
	GitCheckoutOptions,
	SandboxInfo,
	SandboxLaunchOptions,
	SandboxLifecycleStatus,
	SandboxScope,
} from "@meetploy/shared";

/** Persisted sandbox lifecycle record (DB-backed or in-memory). */
export interface SandboxRecord {
	/** Internal id used to name the container + volume. */
	id: string;
	externalId: string;
	containerId: string | null;
	status: SandboxLifecycleStatus;
	volumeName: string;
	image: string;
	/** Last time a command/file op ran; used to tell active from idle. */
	lastActiveAt: Date;
}

/** Persistence + scoping abstraction; provided by the host (DB or memory). */
export interface SandboxStore {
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
	 * Return running sandboxes whose idle time has exceeded their per-sandbox
	 * `sleepAfterS` (and that are not `keepAlive`). Optional: stores that omit it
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
	network?: string;
	harden?: boolean;
}

export interface SandboxManagerOptions {
	store: SandboxStore;
	/** Build the container env + network settings for a launch. */
	prepareLaunch: (
		scope: SandboxScope,
		launch: SandboxLaunchOptions | undefined,
	) => Promise<LaunchPreparation>;
	/** Ensure an image is present (build-or-pull). */
	ensureImage: (image: string) => Promise<void>;
	defaultImage?: string;
	defaultSleepAfterS?: number;
	logger?: SandboxLogger;
	/** Stream container command output to stderr live (useful under `ploy dev`). */
	logExec?: boolean;
}

interface SessionState {
	externalId: string;
	cwd?: string;
	env: Record<string, string>;
}

/**
 * Docker-backed sandbox manager. The persistence/scoping is delegated to a
 * SandboxStore so the same logic powers the DB-backed control plane and the
 * in-memory emulator.
 */
export class SandboxManager {
	private readonly store: SandboxStore;
	private readonly prepareLaunch: SandboxManagerOptions["prepareLaunch"];
	private readonly ensureImage: SandboxManagerOptions["ensureImage"];
	private readonly defaultImage: string;
	private readonly defaultSleepAfterS: number;
	private readonly logger: SandboxLogger;
	private readonly logExec: boolean;

	// In-memory per-sandbox runtime env (setEnvVars) + sessions.
	private readonly runtimeEnv = new Map<string, Record<string, string>>();
	private readonly sessions = new Map<string, SessionState>();
	// Count of container operations (exec/stream/file ops) currently in flight,
	// keyed by sandbox id. A sandbox is "active" iff this is > 0 — a precise
	// command-in-flight signal, not a recency guess. Also gates idle-suspend.
	private readonly inFlight = new Map<string, number>();
	// Per-scope serialization of ensureRunning so concurrent first-uses of the
	// same sandbox don't both create/launch it.
	private readonly ensureLocks = new Map<string, Promise<SandboxRecord>>();

	constructor(options: SandboxManagerOptions) {
		this.store = options.store;
		this.prepareLaunch = options.prepareLaunch;
		this.ensureImage = options.ensureImage;
		this.defaultImage = options.defaultImage ?? DEFAULT_IMAGE;
		this.defaultSleepAfterS = options.defaultSleepAfterS ?? 600;
		this.logger = options.logger ?? defaultLogger;
		this.logExec = options.logExec ?? false;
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
		return (chunk) => process.stderr.write(chunk);
	}

	private containerName(id: string): string {
		return `ploy-sbx-${id}`;
	}

	private volumeName(id: string): string {
		return `ploy-sbx-vol-${id}`;
	}

	/**
	 * Resolve a sandbox by scope, launching or resuming the container as needed.
	 * Serialized per scope so two concurrent first-uses of the same id don't both
	 * race the create (which would 500 on the unique index) or both run a
	 * container with the same name.
	 */
	async ensureRunning(
		scope: SandboxScope,
		launch?: SandboxLaunchOptions,
	): Promise<SandboxRecord> {
		const key = `${scope.projectId}:${scope.externalId}`;
		let prior = this.ensureLocks.get(key);
		while (prior) {
			await prior.catch(() => undefined);
			prior = this.ensureLocks.get(key);
		}
		const run = this.doEnsureRunning(scope, launch);
		this.ensureLocks.set(key, run);
		try {
			return await run;
		} finally {
			if (this.ensureLocks.get(key) === run) {
				this.ensureLocks.delete(key);
			}
		}
	}

	private async doEnsureRunning(
		scope: SandboxScope,
		launch?: SandboxLaunchOptions,
	): Promise<SandboxRecord> {
		const existing = await this.store.find(scope);
		const image = launch?.image ?? existing?.image ?? this.defaultImage;

		// Fast path: a live container already exists.
		if (existing && existing.status !== "destroyed" && existing.containerId) {
			const state = await containerState(existing.containerId);
			if (state === "running") {
				await this.store.touch(existing.id);
				return existing;
			}
			// "exited" (suspended/stopped) or "missing" → recreate against the
			// existing volume below so the env is rebuilt fresh (egress proxy URL,
			// AI token); `docker start` would resume with the stale launch env.
		}

		const prep = await this.prepareLaunch(scope, launch);

		// Obtain a record + volume (new, revived, or recreated).
		let record: SandboxRecord;
		if (existing) {
			const vol =
				existing.volumeName && existing.volumeName !== "pending"
					? existing.volumeName
					: this.volumeName(existing.id);
			await createVolume(vol);
			record = await this.store.update(existing.id, {
				status: "provisioning",
				image,
				volumeName: vol,
			});
		} else {
			record = await this.store.create(scope, {
				image,
				volumeName: "pending",
				sleepAfterS: launch?.sleepAfterS ?? this.defaultSleepAfterS,
				keepAlive: launch?.keepAlive ?? false,
			});
			const vol = this.volumeName(record.id);
			await createVolume(vol);
			record = await this.store.update(record.id, { volumeName: vol });
		}

		// Remove any stale container with the same name before (re)launching.
		await removeContainer(this.containerName(record.id));
		await this.ensureImage(image);

		const containerId = await runContainer({
			name: this.containerName(record.id),
			image,
			volumeName: record.volumeName,
			env: prep.env,
			labels: { "ploy.sandbox": record.id, "ploy.project": scope.projectId },
			network: prep.network,
			harden: prep.harden,
		});

		record = await this.store.update(record.id, {
			containerId,
			status: "running",
			image,
		});

		this.logger.info("Sandbox launched", {
			sandboxId: record.id,
			externalId: scope.externalId,
			projectId: scope.projectId,
		});

		return record;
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
		return records.map((record) => ({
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
		return sessionId
			? this.sessions.get(this.sessionKey(scope, sessionId))
			: undefined;
	}

	private resolveEnv(
		sandboxId: string,
		session: SessionState | undefined,
		extra?: Record<string, string>,
	): Record<string, string> {
		return {
			...(this.runtimeEnv.get(sandboxId) ?? {}),
			...(session?.env ?? {}),
			...(extra ?? {}),
		};
	}

	private resolveCwd(
		session: SessionState | undefined,
		optionCwd?: string,
	): string {
		return optionCwd ?? session?.cwd ?? SANDBOX_WORKDIR;
	}

	private resolvePath(session: SessionState | undefined, path: string): string {
		if (path.startsWith("/")) {
			return path;
		}
		const cwd = session?.cwd ?? SANDBOX_WORKDIR;
		return cwd.endsWith("/") ? `${cwd}${path}` : `${cwd}/${path}`;
	}

	async createSession(
		scope: SandboxScope,
		options?: { cwd?: string; env?: Record<string, string> },
	): Promise<{ sessionId: string }> {
		await this.ensureRunning(scope);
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
		const result = await this.withInFlight(record.id, () =>
			execInContainer(containerId, command, {
				cwd: this.resolveCwd(session, options?.cwd),
				env: this.resolveEnv(record.id, session, options?.env),
				onOutput: sink ? (chunk) => sink(chunk) : undefined,
				timeoutMs: options?.timeoutMs,
			}),
		);
		await this.store.touch(record.id);
		return {
			stdout: result.stdout,
			stderr: result.stderr,
			exitCode: result.exitCode,
			success: result.exitCode === 0,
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
		const child = spawnDockerExec(record.containerId, command, {
			cwd: this.resolveCwd(session, options?.cwd),
			env: this.resolveEnv(record.id, session, options?.env),
		});
		await this.store.touch(record.id);
		const sink = this.execSink(record.externalId, command);

		// The command stays in flight for the whole stream lifetime, so the idle
		// sweeper won't suspend the sandbox mid-run and the UI shows it active.
		this.beginOp(record.id);
		let settled = false;
		// Honor the hard timeout: kill the command after timeoutMs. The kill fires
		// 'close', which closes the stream and decrements in-flight via finish().
		const timeout =
			options?.timeoutMs && options.timeoutMs > 0
				? setTimeout(() => child.kill("SIGKILL"), options.timeoutMs)
				: undefined;
		const finish = () => {
			if (settled) {
				return;
			}
			settled = true;
			if (timeout) {
				clearTimeout(timeout);
			}
			this.endOp(record.id);
			void this.store.touch(record.id);
		};

		return new ReadableStream<Uint8Array>({
			start(controller) {
				child.stdout.on("data", (chunk: Buffer) => {
					sink?.(chunk.toString());
					controller.enqueue(new Uint8Array(chunk));
				});
				child.stderr.on("data", (chunk: Buffer) => {
					sink?.(chunk.toString());
					controller.enqueue(new Uint8Array(chunk));
				});
				child.on("close", () => {
					finish();
					controller.close();
				});
				child.on("error", (err) => {
					finish();
					controller.error(err);
				});
			},
			cancel() {
				child.kill();
				finish();
			},
		});
	}

	async writeFile(
		scope: SandboxScope,
		path: string,
		content: string,
		launch?: SandboxLaunchOptions,
		sessionId?: string,
	): Promise<void> {
		const record = await this.ensureRunning(scope, launch);
		if (!record.containerId) {
			throw new Error("Sandbox container not available");
		}
		const session = this.getSession(scope, sessionId);
		const containerId = record.containerId;
		await this.withInFlight(record.id, () =>
			writeFileInContainer(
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
	): Promise<{ content: string }> {
		const record = await this.ensureRunning(scope);
		if (!record.containerId) {
			throw new Error("Sandbox container not available");
		}
		const session = this.getSession(scope, sessionId);
		const containerId = record.containerId;
		const result = await this.withInFlight(record.id, () =>
			execInContainer(
				containerId,
				`cat ${shellQuote(this.resolvePath(session, path))}`,
			),
		);
		if (result.exitCode !== 0) {
			throw new Error(`readFile failed: ${result.stderr}`);
		}
		await this.store.touch(record.id);
		return { content: result.stdout };
	}

	async deleteFile(
		scope: SandboxScope,
		path: string,
		sessionId?: string,
	): Promise<void> {
		const record = await this.ensureRunning(scope);
		if (!record.containerId) {
			throw new Error("Sandbox container not available");
		}
		const session = this.getSession(scope, sessionId);
		const containerId = record.containerId;
		await this.withInFlight(record.id, () =>
			execInContainer(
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
	): Promise<void> {
		const record = await this.ensureRunning(scope);
		if (!record.containerId) {
			throw new Error("Sandbox container not available");
		}
		const session = this.getSession(scope, sessionId);
		const flag = options?.recursive === false ? "" : "-p ";
		const containerId = record.containerId;
		const result = await this.withInFlight(record.id, () =>
			execInContainer(
				containerId,
				`mkdir ${flag}${shellQuote(this.resolvePath(session, path))}`,
			),
		);
		if (result.exitCode !== 0) {
			throw new Error(`mkdir failed: ${result.stderr}`);
		}
		await this.store.touch(record.id);
	}

	async listFiles(
		scope: SandboxScope,
		path: string,
		sessionId?: string,
	): Promise<FileEntry[]> {
		const record = await this.ensureRunning(scope);
		if (!record.containerId) {
			throw new Error("Sandbox container not available");
		}
		const session = this.getSession(scope, sessionId);
		const resolved = this.resolvePath(session, path);
		const containerId = record.containerId;
		// One entry per line: "<type>\t<name>\t<size>"
		const script = `cd ${shellQuote(resolved)} && for f in * .[!.]*; do [ -e "$f" ] || continue; if [ -d "$f" ]; then printf 'directory\\t%s\\t0\\n' "$f"; else printf 'file\\t%s\\t%s\\n' "$f" "$(wc -c < "$f")"; fi; done`;
		const result = await this.withInFlight(record.id, () =>
			execInContainer(containerId, script),
		);
		if (result.exitCode !== 0) {
			throw new Error(`listFiles failed: ${result.stderr}`);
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
		const record = await this.ensureRunning(scope, launch);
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
		parts.push(shellQuote(repoUrl));
		if (options?.targetDir) {
			parts.push(shellQuote(options.targetDir));
		}
		const command = parts.join(" ");
		const sink = this.execSink(record.externalId, command);
		const containerId = record.containerId;
		const result = await this.withInFlight(record.id, () =>
			execInContainer(containerId, command, {
				cwd: this.resolveCwd(session),
				env: this.resolveEnv(record.id, session),
				onOutput: sink ? (chunk) => sink(chunk) : undefined,
			}),
		);
		if (result.exitCode !== 0) {
			throw new Error(`gitCheckout failed: ${result.stderr}`);
		}
		await this.store.touch(record.id);
	}

	async setEnvVars(
		scope: SandboxScope,
		vars: Record<string, string>,
		sessionId?: string,
	): Promise<void> {
		const record = await this.ensureRunning(scope);
		if (sessionId) {
			const key = this.sessionKey(scope, sessionId);
			const session = this.sessions.get(key) ?? {
				externalId: scope.externalId,
				env: {},
			};
			this.sessions.set(key, {
				...session,
				env: { ...session.env, ...vars },
			});
			return;
		}
		this.runtimeEnv.set(record.id, {
			...(this.runtimeEnv.get(record.id) ?? {}),
			...vars,
		});
	}

	async destroy(scope: SandboxScope): Promise<void> {
		const existing = await this.store.find(scope);
		if (!existing) {
			return;
		}
		if (existing.containerId) {
			await removeContainer(existing.containerId);
		}
		await removeVolume(existing.volumeName);
		this.runtimeEnv.delete(existing.id);
		await this.store.update(existing.id, {
			status: "destroyed",
			containerId: null,
		});
		this.logger.info("Sandbox destroyed", { sandboxId: existing.id });
	}

	async stop(scope: SandboxScope): Promise<void> {
		const existing = await this.store.find(scope);
		if (!existing?.containerId) {
			return;
		}
		await stopContainer(existing.containerId);
		await this.store.update(existing.id, { status: "stopped" });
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
			// Never suspend a sandbox with a command in flight, even if its
			// lastActiveAt looks stale (e.g. a long streamed run).
			if (this.isBusy(record.id)) {
				continue;
			}
			try {
				if (record.containerId) {
					await stopContainer(record.containerId);
				}
				await this.store.update(record.id, { status: "sleeping" });
				suspended += 1;
				this.logger.info("Sandbox suspended (idle)", {
					sandboxId: record.id,
					externalId: record.externalId,
				});
			} catch (error) {
				this.logger.error("Failed to suspend idle sandbox", {
					sandboxId: record.id,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
		return suspended;
	}
}

/** Convenience id generator for in-memory stores. */
export function generateSandboxId(): string {
	return randomUUID();
}

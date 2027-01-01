import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as sleep } from "node:timers/promises";

import {
	artifactTransferLimit,
	DEFAULT_ARTIFACT_LIMITS,
	unpackArtifact,
} from "@/agent/artifact.js";
import { buildJobSchema, logSchema, resultSchema } from "@/agent/protocol.js";
import { buildProject } from "@/services/build-project.js";
import { resolveCloneCredentials } from "@/services/clone-credentials.js";
import { compactsWorkers } from "@/services/compact-worker.js";
import {
	deploymentDeadline,
	DEPLOYMENT_TIMEOUT_MINUTES,
} from "@/services/deployment-timeout.js";
import { runningDeployments } from "@/services/lock-manager.js";
import {
	validateBuiltPloyConfig,
	type PloyConfig,
} from "@/services/ploy-config.js";
import { addLogEntry } from "@/utils/add-log-entry.js";
import { killActiveProcess } from "@/utils/exec-stream.js";

import { redisClient } from "@meetploy/cache";
import { db, getGitHubAppInstallationToken, renewLock } from "@meetploy/db";
import { logger } from "@meetploy/logger";
import { isPloyRepository } from "@meetploy/shared";
import {
	BUILD_MACHINE_SPECS,
	BuildLogLevel,
	type BuildMachineType,
} from "@meetploy/shared/build-enums";
import { validateStaticConfig } from "@meetploy/tools/build";
import {
	requestSandbox,
	SandboxControlError,
} from "@meetploy/tools/sandbox-control";

import { buildSandboxId, usesSandbox } from "./config.js";

import type { BuildResult } from "@/services/build.js";
import type {
	SandboxLaunchOptions,
	SandboxProcessInfo,
	SandboxScope,
} from "@meetploy/shared";

/**
 * Starts the build agent right away, even while Boat is still loading a
 * resumed sandbox's home directory: the agent fetches the repository during
 * the load and waits for it to finish only before installing (see
 * agent/hydration.ts). Never `exec` the agent: the process wrapper records the
 * exit code after this command returns.
 */
export const AGENT_COMMAND = "node build-agent.cjs job.json";

/**
 * How long after a build sandbox's launch later builds may still start on it.
 * Bounds Boat's auto-stop backstop, which counts from the launch.
 */
const REUSE_WINDOW_MS = 60 * 60_000;

/**
 * How long one control step rides out a sandbox provider outage or a restart
 * of the sandbox control plane, counted from the first failure.
 */
const TRANSIENT_RETRY_MS = 180_000;

/**
 * Starting the agent is several sequential provider round trips in the sandbox
 * service (staging the run script, env and command, starting it detached, then
 * polling for its pid), each bounded by the provider's 30s control deadline.
 * Right after launch, while the home directory is still hydrating, these took
 * longer than a single control call, so a 30s budget aborted the build even
 * though the agent then started. The start is never retried (it would run a
 * second agent), so it gets a budget that covers the whole sequence.
 */
export const PROCESS_START_TIMEOUT_MS = 240_000;

/** Socket-level failures seen while the control plane restarts. */
const CONNECTION_ERROR_CODES = new Set([
	"ECONNREFUSED",
	"ECONNRESET",
	"EPIPE",
	"ETIMEDOUT",
	"EHOSTUNREACH",
	"ENETUNREACH",
	"EAI_AGAIN",
	"UND_ERR_SOCKET",
	"UND_ERR_CLOSED",
	"UND_ERR_CONNECT_TIMEOUT",
	"UND_ERR_HEADERS_TIMEOUT",
	"UND_ERR_BODY_TIMEOUT",
]);

/** No artifact bytes arrived for too long; the transfer is presumed dead. */
export class TransferStalledError extends Error {
	public constructor(ms: number) {
		super(
			`Build output transfer stalled (no data for ${String(Math.round(ms / 1000))}s)`,
		);
		this.name = "TransferStalledError";
	}
}

function hasConnectionErrorCode(error: unknown): boolean {
	let current: unknown = error;
	for (let depth = 0; current instanceof Error && depth < 5; depth++) {
		const code = (current as { code?: unknown }).code;
		if (typeof code === "string" && CONNECTION_ERROR_CODES.has(code)) {
			return true;
		}
		current = current.cause;
	}
	return false;
}

/**
 * The build sandbox or its process vanished mid-build (sandbox service or
 * provider restart), so the attempt says nothing about the project.
 */
export class BuildRuntimeLostError extends Error {
	public constructor() {
		super("Build runtime disappeared");
		this.name = "BuildRuntimeLostError";
	}
}

/** The build agent exited unsuccessfully: the build itself failed. */
export class BuildProcessFailedError extends Error {
	public constructor() {
		super("Build process failed");
		this.name = "BuildProcessFailedError";
	}
}

/**
 * Whether a build failed because the platform interrupted it (lost build
 * runtime, sandbox provider or control plane unreachable after retries) rather
 * than because of the project.
 */
export function isPlatformInterruption(error: unknown): boolean {
	return (
		error instanceof BuildRuntimeLostError ||
		isTransientSandboxError(error, { idempotentRead: true })
	);
}

/**
 * The sandbox provider (or the control plane itself) being briefly
 * unreachable, as opposed to a request that will keep failing. For idempotent
 * reads (status checks, logs, the finished artifact) a server error or an
 * unanswered request is retried too: a restarting control plane produces both,
 * and repeating the read is harmless.
 */
export function isTransientSandboxError(
	error: unknown,
	{ idempotentRead = false }: { idempotentRead?: boolean } = {},
): boolean {
	if (error instanceof SandboxControlError) {
		return (
			error.code === "unavailable" ||
			error.code === "capacity" ||
			(idempotentRead && error.status >= 500)
		);
	}
	if (error instanceof TransferStalledError) {
		return true;
	}
	if (
		error instanceof TypeError &&
		// "terminated": the response was cut off mid-body.
		(error.message === "fetch failed" || error.message === "terminated")
	) {
		return true;
	}
	if (
		idempotentRead &&
		error instanceof Error &&
		error.name === "TimeoutError"
	) {
		return true;
	}
	return hasConnectionErrorCode(error);
}

/**
 * A branch's cached machine did not start in time: reported by the sandbox
 * service, or the launch call ran into its own deadline.
 */
function isStartTimeout(error: unknown): boolean {
	return error instanceof SandboxControlError
		? error.code === "start_timeout"
		: error instanceof Error && error.name === "TimeoutError";
}

/**
 * How many cached machines may be replaced per window, over all branches and
 * builders. More late starts than that mean the provider is slow, and then
 * deleting healthy caches makes it worse.
 */
export const REPLACEMENT_LIMIT = 3;
const REPLACEMENT_WINDOW_SECONDS = 600;

/** Takes one of the shared replacement slots; each frees itself. */
async function takeReplacementSlot(deploymentId: string): Promise<boolean> {
	for (let slot = 0; slot < REPLACEMENT_LIMIT; slot++) {
		const taken = await redisClient.set(
			`build-replacement:${String(slot)}`,
			deploymentId,
			"EX",
			REPLACEMENT_WINDOW_SECONDS,
			"NX",
		);
		if (taken) {
			return true;
		}
	}
	return false;
}

/** Retries idempotent control steps through short provider outages. */
async function retryTransient<T>(
	step: () => Promise<T>,
	signal?: AbortSignal,
	{
		idempotentRead = false,
		onRetry,
	}: { idempotentRead?: boolean; onRetry?: (error: unknown) => void } = {},
): Promise<T> {
	let deadline: number | undefined;
	for (let attempt = 0; ; attempt++) {
		try {
			return await step();
		} catch (error) {
			deadline ??= Date.now() + TRANSIENT_RETRY_MS;
			if (
				!isTransientSandboxError(error, { idempotentRead }) ||
				signal?.aborted ||
				Date.now() >= deadline
			) {
				throw error;
			}
			onRetry?.(error);
			await sleep(Math.min(2000 * 2 ** attempt, 20_000), undefined, {
				signal,
			});
		}
	}
}

const active = new Map<
	string,
	{ abort: AbortController; finished: Promise<void> }
>();
const artifacts = new Map<string, string>();
export async function disposeBuildArtifacts(
	deploymentId: string,
): Promise<void> {
	const path = artifacts.get(deploymentId);
	if (path) {
		await rm(path, { recursive: true, force: true });
		artifacts.delete(deploymentId);
	}
}
export async function cancelBuild(deploymentId: string): Promise<void> {
	killActiveProcess(deploymentId);
	const run = active.get(deploymentId);
	if (run) {
		run.abort.abort();
		await run.finished;
	}
}
export async function cancelAllBuilds(): Promise<void> {
	await Promise.all([...active.keys()].map(cancelBuild));
}

function nonNegative(name: string, fallback: number): number {
	const value = Number(process.env[name] || fallback);
	if (!Number.isSafeInteger(value) || value < 0) {
		throw new Error(`Invalid ${name}`);
	}
	return value;
}

function positive(name: string, fallback: number): number {
	const value = Number(process.env[name] || fallback);
	if (!Number.isSafeInteger(value) || value <= 0) {
		throw new Error(`Invalid ${name}`);
	}
	return value;
}

type BuildSandboxSizing = Pick<SandboxLaunchOptions, "machineType"> & {
	resources: NonNullable<SandboxLaunchOptions["resources"]>;
};

/**
 * Size of an organization's build sandboxes. `cache` is the operator default
 * the branch cache fingerprint is hashed at, so resizing keeps the cache;
 * `launch` is what the sandbox starts with. Boat uses the machine type and
 * Docker the resources. Without an override the launch names the default
 * type explicitly so a resume moves a previously resized sandbox back.
 */
export function buildSandboxSizing(
	override: BuildMachineType | null | undefined,
): { cache: BuildSandboxSizing; launch: BuildSandboxSizing } {
	const cache = {
		machineType: process.env.BUILD_SANDBOX_MACHINE_TYPE || undefined,
		resources: {
			memoryMb: positive("BUILD_SANDBOX_MEMORY_MB", 8192),
			cpus: positive("BUILD_SANDBOX_CPUS", 2),
			pids: positive("BUILD_SANDBOX_PIDS", 512),
		},
	};
	if (!override) {
		return {
			cache,
			launch: { ...cache, machineType: cache.machineType ?? "default" },
		};
	}
	const spec = BUILD_MACHINE_SPECS[override];
	return {
		cache,
		launch: {
			machineType: override,
			resources: {
				memoryMb: spec.memoryGb * 1024,
				cpus: spec.vcpu,
				pids: cache.resources.pids,
			},
		},
	};
}

export async function executeBuild(
	...args: Parameters<typeof buildProject>
): Promise<BuildResult> {
	const [
		repositoryId,
		deploymentId,
		,
		environmentVariables,
		projectKind,
		customBuildCommand,
		customOutDir,
		basePath,
		isMonorepo,
		baseDirectory,
		installBase,
		buildCommandInInstallBase,
		projectId,
		ployConfigPath,
	] = args;
	if (!deploymentId || !projectId) {
		return await buildProject(...args);
	}
	const deployment = await db.query.deployment.findFirst({
		where: { id: { eq: deploymentId } },
		with: { project: { with: { repository: true, organization: true } } },
	});
	if (!deployment?.project?.repository) {
		throw new Error("Build repository unavailable");
	}
	if (!usesSandbox(deployment.project.organizationId)) {
		return await buildProject(...args);
	}
	if (!process.env.SANDBOX_AUTH_TOKEN) {
		throw new Error("Sandbox build control authentication is not configured");
	}
	const repository = deployment.project.repository;
	let cloneUrl = repository.cloneUrl;
	let gitUsername: string | undefined;
	let token: string | null;
	if (isPloyRepository(repository)) {
		const credentials = await resolveCloneCredentials(repository);
		if (!credentials || typeof credentials.auth === "string") {
			throw new Error("Could not mint a read-only Ploy Git clone token");
		}
		cloneUrl = credentials.cloneUrl;
		gitUsername = credentials.auth.username;
		token = credentials.auth.token;
	} else {
		token = await getGitHubAppInstallationToken(repositoryId, {
			readOnly: true,
		});
	}
	if (!token) {
		throw new Error(
			"Sandbox builds require a repository-scoped GitHub installation token",
		);
	}
	const artifactLimits = {
		maxBytes: positive(
			"BUILD_ARTIFACT_MAX_BYTES",
			DEFAULT_ARTIFACT_LIMITS.maxBytes,
		),
		maxFiles: positive(
			"BUILD_ARTIFACT_MAX_FILES",
			DEFAULT_ARTIFACT_LIMITS.maxFiles,
		),
	};
	const job = buildJobSchema.parse({
		artifactLimits,
		version: 1,
		deploymentId,
		projectId,
		cloneUrl,
		branch: deployment.branch,
		commitSha: deployment.commitSha,
		gitToken: token,
		...(gitUsername ? { gitUsername } : {}),
		environmentVariables: environmentVariables ?? {},
		projectKind: projectKind ?? "static",
		customBuildCommand,
		customOutDir,
		basePath,
		isMonorepo,
		baseDirectory,
		installBase,
		buildCommandInInstallBase,
		ployConfigPath,
		compactWorkers: compactsWorkers(),
	});
	const scope: SandboxScope = {
		organizationId: deployment.project.organizationId,
		projectId,
		deploymentId,
		bindingName: "__ploy_build",
		externalId: buildSandboxId(projectId, deployment.branch),
	};
	const deploymentBudgetMs = DEPLOYMENT_TIMEOUT_MINUTES * 60_000;
	const timeoutMs =
		deploymentDeadline(deployment.startedAt ?? new Date()) - Date.now();
	if (timeoutMs <= 0) {
		throw new Error("Deployment timed out");
	}
	const abort = new AbortController();
	const signal = AbortSignal.any([
		abort.signal,
		AbortSignal.timeout(timeoutMs),
	]);
	let finish!: () => void;
	const finished = new Promise<void>((resolve) => {
		finish = resolve;
	});

	const call = (
		action: string,
		body: Record<string, unknown> = {},
		timeout = 30_000,
	) =>
		requestSandbox(
			scope.externalId,
			action,
			{ scope, ...body },
			{ signal, timeoutMs: timeout },
		);
	const owner = runningDeployments.get(deploymentId);
	const ownsBranch = async () => {
		if (
			!owner?.buildLockKey ||
			!owner.buildLockOwner ||
			!(await renewLock(owner.buildLockKey, owner.buildLockOwner))
		) {
			throw new Error("Build ownership lost");
		}
	};

	// Runs after aborts too, so it never takes the deployment signal.
	const control = (action: string) =>
		retryTransient(() =>
			requestSandbox(
				scope.externalId,
				action,
				{ scope },
				{ timeoutMs: 240_000 },
			),
		);
	/**
	 * Deletes the branch's machine. One whose creation was never answered can't
	 * be deleted yet; it is still empty, and the next launch adopts it.
	 */
	const deleteMachine = async (destroy: () => Promise<unknown>) => {
		try {
			await destroy();
		} catch (error) {
			if (
				!(error instanceof SandboxControlError) ||
				error.code !== "creation_pending"
			) {
				throw error;
			}
			logger.info("Build sandbox creation is still open; continuing it", {
				deploymentId,
			});
		}
	};
	const cleanup = async () => {
		await ownsBranch();
		try {
			await control("stop");
		} catch (error) {
			// Keep the branch cache unless the sandbox itself can't be stopped.
			if (isTransientSandboxError(error)) {
				throw error;
			}
			await deleteMachine(() => control("destroy"));
		}
	};
	// A finished build leaves its sandbox running this long so the next push on
	// the branch skips the stop, resume and file loading. 0 stops it right away.
	const idleSeconds = nonNegative("BUILD_SANDBOX_IDLE_SECONDS", 600);
	// Builds may start on a running sandbox until this long after its launch.
	// Boat's auto-stop counts from the launch, not from activity, so its TTL
	// covers this window plus a full deployment.
	const reuseWindowMs = idleSeconds > 0 ? REUSE_WINDOW_MS : 0;
	const baseTtlSeconds = deploymentBudgetMs / 1000 + 600;
	const machineOverride = deployment.project.organization?.buildMachineType;
	const sizing = buildSandboxSizing(machineOverride);
	// Tags the launch time so a running sandbox of another size isn't reused.
	const sizeTag = machineOverride ?? "";
	const { sleepAfterS, ...launch } = {
		keepAlive: idleSeconds === 0,
		image:
			process.env.BUILD_SANDBOX_IMAGE ||
			"ghcr.io/meetploy/ploy-build-runtime:latest",
		template: process.env.BUILD_SANDBOX_TEMPLATE || "ploy-build",
		templateSnapshotId:
			process.env.BUILD_SANDBOX_TEMPLATE_SNAPSHOT_ID || undefined,
		// Key order is part of the cache fingerprint; keep it stable.
		machineType: sizing.cache.machineType,
		ttlSeconds: baseTtlSeconds + reuseWindowMs / 1000,
		resources: sizing.cache.resources,
		sleepAfterS: idleSeconds > 0 ? idleSeconds : undefined,
	} satisfies SandboxLaunchOptions;
	const sandboxLaunch: SandboxLaunchOptions = {
		...launch,
		...sizing.launch,
		sleepAfterS,
	};
	// Lifecycle settings don't change the cached filesystem. Hash them at their
	// original values so existing branch caches stay valid.
	const fingerprint = createHash("sha256")
		.update(
			JSON.stringify({
				repositoryId,
				cloneUrl: job.cloneUrl,
				launch: { ...launch, keepAlive: true, ttlSeconds: baseTtlSeconds },
			}),
		)
		.digest("hex");
	const cacheKey = `build-profile:${scope.externalId}`;
	const launchedKey = `build-launched:${scope.externalId}`;
	/** Reuse the branch's still-running sandbox when one is safely usable. */
	const reuseRunning = async (): Promise<boolean> => {
		const [launched = "", launchedSize = ""] =
			(await redisClient.get(launchedKey))?.split("|") ?? [];
		const launchedAt = Number(launched);
		if (
			!reuseWindowMs ||
			launchedSize !== sizeTag ||
			!Number.isFinite(launchedAt) ||
			launchedAt <= 0 ||
			Date.now() - launchedAt > reuseWindowMs
		) {
			return false;
		}
		try {
			await ownsBranch();
			const response = await call(
				"build/reuse",
				{ launch: sandboxLaunch },
				120_000,
			);
			return ((await response.json()) as { reused?: boolean }).reused === true;
		} catch (error) {
			if (signal.aborted) {
				throw error;
			}
			logger.warn("Could not reuse the running build sandbox", {
				deploymentId,
				error: error instanceof Error ? error.message : String(error),
			});
			return false;
		}
	};
	const heartbeat = setInterval(() => {
		void ownsBranch().catch(() => abort.abort());
	}, 15_000);
	heartbeat.unref();
	active.set(deploymentId, { abort, finished });
	let built = false;
	/** Keep a successfully built sandbox for the next push; otherwise stop it. */
	const finishSandbox = async () => {
		if (built && idleSeconds > 0) {
			try {
				await ownsBranch();
				await control("build/release");
				return;
			} catch (error) {
				logger.warn("Could not keep the build sandbox running; stopping it", {
					deploymentId,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
		await cleanup();
	};
	try {
		addLogEntry(
			deploymentId,
			BuildLogLevel.INFO,
			"Preparing build environment...",
		);
		if (machineOverride) {
			const spec = BUILD_MACHINE_SPECS[machineOverride];
			addLogEntry(
				deploymentId,
				BuildLogLevel.INFO,
				`Build machine: ${spec.label} (${String(spec.vcpu)} vCPU, ${String(spec.memoryGb)} GB RAM), set in organization settings`,
			);
		}
		/**
		 * Deletes a cached machine that did not start in time, so this build and
		 * later ones don't wait for the same machine again.
		 */
		const replaceCached = async (startError: unknown): Promise<void> => {
			await ownsBranch();
			if (!(await takeReplacementSlot(deploymentId))) {
				logger.warn(
					"Cached build sandbox did not start in time; replacement limit reached, keeping it",
					{
						deploymentId,
						limit: REPLACEMENT_LIMIT,
						windowSeconds: REPLACEMENT_WINDOW_SECONDS,
					},
				);
				throw startError;
			}
			logger.warn("Cached build sandbox did not start in time; replacing it", {
				deploymentId,
				error:
					startError instanceof Error ? startError.message : String(startError),
			});
			addLogEntry(
				deploymentId,
				BuildLogLevel.WARNING,
				"This branch's cached build environment did not start in time; creating a fresh build environment...",
			);
			try {
				await control("destroy");
			} catch (error) {
				logger.error("Could not replace the cached build sandbox", {
					deploymentId,
					error: error instanceof Error ? error.message : String(error),
				});
				throw startError;
			}
			await redisClient.del(cacheKey);
		};
		/**
		 * Starts the branch's build environment, from its cache unless `fresh`
		 * gives the reason to start a new one. A cached environment that does not
		 * start in time is replaced by a fresh one. Returns whether the cache was
		 * used.
		 */
		const prepare = async (fresh?: string): Promise<boolean> => {
			const preparing = Date.now();
			let cached =
				!fresh &&
				!deployment.clearCache &&
				(await redisClient.get(cacheKey)) === fingerprint;
			// Reuse kills whatever an abandoned prior attempt left running.
			if (cached && (await reuseRunning())) {
				addLogEntry(
					deploymentId,
					BuildLogLevel.INFO,
					`Reused this branch's running build environment in ${Math.round((Date.now() - preparing) / 1000)}s`,
				);
			} else {
				// Branch ownership is held by the caller. Stop any abandoned prior
				// attempt before touching its workspace, even when the previous
				// cleanup failed.
				await cleanup();
				if (!cached) {
					addLogEntry(
						deploymentId,
						BuildLogLevel.INFO,
						fresh ??
							(deployment.clearCache
								? "Clearing this branch's build cache; creating a fresh build environment..."
								: "No build cache for this branch yet; creating a fresh build environment..."),
					);
					await deleteMachine(() =>
						retryTransient(() => call("destroy", {}, 240_000), signal),
					);
					await redisClient.del(cacheKey);
				} else {
					addLogEntry(
						deploymentId,
						BuildLogLevel.INFO,
						"Resuming this branch's cached build environment...",
					);
				}
				let launching = Date.now();
				let waiting = false;
				const launchSandbox = () =>
					retryTransient(
						() => call("launch", { launch: sandboxLaunch }, 240_000),
						signal,
						{
							onRetry: (error) => {
								if (
									!waiting &&
									error instanceof SandboxControlError &&
									error.code === "capacity"
								) {
									waiting = true;
									addLogEntry(
										deploymentId,
										BuildLogLevel.INFO,
										"Waiting for a free build machine.",
									);
								}
							},
						},
					);
				try {
					await launchSandbox();
				} catch (error) {
					if (!cached || signal.aborted || !isStartTimeout(error)) {
						throw error;
					}
					await replaceCached(error);
					cached = false;
					launching = Date.now();
					await launchSandbox();
				}
				await redisClient.set(
					launchedKey,
					sizeTag ? `${launching}|${sizeTag}` : String(launching),
					"EX",
					launch.ttlSeconds,
				);
				addLogEntry(
					deploymentId,
					BuildLogLevel.INFO,
					`Build environment started in ${Math.round((Date.now() - preparing) / 1000)}s`,
				);
			}
			await redisClient.set(cacheKey, fingerprint);
			return cached;
		};
		const agent = await readFile(
			new URL("../../agent/build-agent.cjs", import.meta.url),
			"utf8",
		);
		const jobFile = JSON.stringify(job);
		job.gitToken = "";
		/** Runs the build agent in the prepared environment until it exits. */
		const runAgent = async () => {
			await retryTransient(
				() =>
					call("files/write", {
						path: "build-agent.cjs",
						content: agent,
						launch: sandboxLaunch,
					}),
				signal,
			);
			await retryTransient(
				() =>
					call("files/write", {
						path: "job.json",
						content: jobFile,
						launch: sandboxLaunch,
					}),
				signal,
			);
			const process = (await call(
				"processes/start",
				{ command: AGENT_COMMAND, launch: sandboxLaunch },
				PROCESS_START_TIMEOUT_MS,
			).then((r) => r.json())) as SandboxProcessInfo;
			const processId =
				"process" in process
					? (process as { process: SandboxProcessInfo }).process.id
					: process.id;
			if (!processId) {
				throw new Error("Missing build process identity");
			}
			let offset = 0;
			let pending = "";
			const decoder = new StringDecoder("utf8");
			const relay = (line: string) => {
				const parsed = logSchema.safeParse(JSON.parse(line));
				if (!parsed.success) {
					throw new Error("Invalid build log");
				}
				addLogEntry(
					deploymentId,
					parsed.data.level as BuildLogLevel,
					parsed.data.message,
					parsed.data.command,
				);
			};
			for (;;) {
				const state = (await retryTransient(
					() => call("processes/peek", { processId }).then((r) => r.json()),
					signal,
					{ idempotentRead: true },
				)) as { process: SandboxProcessInfo | null };
				if (!state.process) {
					throw new BuildRuntimeLostError();
				}
				for (;;) {
					const logs = (await retryTransient(
						() =>
							call("processes/logs", {
								processId,
								offset,
								maxBytes: 65536,
							}).then((r) => r.json()),
						signal,
						{ idempotentRead: true },
					)) as { chunk: string; nextOffset: number };
					const bytes = Buffer.from(logs.chunk, "base64");
					if (
						bytes.length > 65536 ||
						logs.nextOffset !== offset + bytes.length
					) {
						throw new Error("Invalid build log offset");
					}
					offset = logs.nextOffset;
					pending += decoder.write(bytes);
					let newline: number;
					while ((newline = pending.indexOf("\n")) >= 0) {
						const line = pending.slice(0, newline);
						pending = pending.slice(newline + 1);
						if (line) {
							relay(line);
						}
					}
					if (Buffer.byteLength(pending) > 128 * 1024) {
						throw new Error("Build log line too large");
					}
					if (bytes.length < 65536) {
						break;
					}
				}
				if (state.process.status !== "running") {
					if (state.process.exitCode !== 0) {
						throw new BuildProcessFailedError();
					}
					if (pending) {
						throw new Error("Incomplete build log");
					}
					return;
				}
				await sleep(2000, undefined, { signal });
			}
		};
		const cached = await prepare();
		try {
			await runAgent();
		} catch (error) {
			// A cached environment can carry damage from an earlier build, such as
			// files missing from node_modules that the package manager still
			// considers installed, and then fails every later build on the branch.
			// Retry once from scratch so one broken cache can't block a branch.
			if (!cached || !(error instanceof BuildProcessFailedError)) {
				throw error;
			}
			addLogEntry(
				deploymentId,
				BuildLogLevel.WARNING,
				"The build failed in this branch's cached build environment; retrying once in a fresh build environment in case the cache is broken...",
			);
			await prepare("Creating a fresh build environment...");
			await runAgent();
		}
		const base = processEnvBuildDir();
		await mkdir(base, { recursive: true });
		const directory = await mkdtemp(join(base, "ploy-remote-"));
		artifacts.set(deploymentId, directory);
		const stallMs = positive("BUILD_ARTIFACT_STALL_MS", 120_000);
		// result.pack stays in the sandbox, so a transfer cut off (e.g. by a
		// control-plane restart) or stalled starts over into a clean directory.
		await retryTransient(
			async () => {
				await rm(directory, { recursive: true, force: true });
				const stall = stallGuard(stallMs);
				try {
					const response = await requestSandbox(
						scope.externalId,
						"files/download",
						{
							scope,
							path: "result.pack",
							maxBytes: artifactTransferLimit(artifactLimits),
						},
						{ signal: AbortSignal.any([signal, stall.signal]), timeoutMs },
					);
					if (!response.body) {
						throw new Error("Missing build artifact");
					}
					await unpackArtifact(
						stall.watch(response.body),
						directory,
						artifactLimits,
					);
				} finally {
					stall.dispose();
				}
			},
			signal,
			{
				idempotentRead: true,
				onRetry: (error) =>
					addLogEntry(
						deploymentId,
						BuildLogLevel.WARNING,
						`Build output transfer interrupted (${error instanceof Error ? error.message : String(error)}); retrying...`,
					),
			},
		);
		const manifestPath = join(directory, "result.json");
		if ((await stat(manifestPath)).size > 1024 * 1024) {
			throw new Error("Build manifest too large");
		}
		const result = resultSchema.parse(
			JSON.parse(await readFile(manifestPath, "utf8")),
		);
		const ployConfig = result.ployConfig
			? validateBuiltPloyConfig(result.ployConfig as PloyConfig)
			: null;
		if ((ployConfig?.kind ?? job.projectKind) === "static") {
			validateStaticConfig({
				...ployConfig,
				out: ployConfig?.out ?? job.customOutDir,
			});
		}
		built = true;
		return {
			...result,
			success: true,
			ployConfig,
			outputDir: join(directory, result.outputDir),
			assetsDir: result.assetsDir
				? join(directory, result.assetsDir)
				: undefined,
			migrationsDir: result.migrationsDir
				? join(directory, result.migrationsDir)
				: undefined,
		};
	} finally {
		try {
			await finishSandbox().catch((error: unknown) => {
				// The artifact is already local; the next attempt on this branch (or
				// abandoned-build reconciliation) stops the sandbox instead.
				if (!built || !isTransientSandboxError(error)) {
					throw error;
				}
				logger.warn("Could not stop build sandbox after a successful build", {
					deploymentId,
					error: error instanceof Error ? error.message : String(error),
				});
			});
		} finally {
			clearInterval(heartbeat);
			active.delete(deploymentId);
			finish();
		}
	}
}
/**
 * Aborts a transfer once no data has arrived for `ms`. The per-request
 * deadline is the whole remaining deployment budget, so without this a
 * connection that silently died holds the build until the deployment times
 * out.
 */
function stallGuard(ms: number) {
	const abort = new AbortController();
	let timer: NodeJS.Timeout | undefined;
	const arm = () => {
		clearTimeout(timer);
		timer = setTimeout(() => abort.abort(new TransferStalledError(ms)), ms);
	};
	arm();
	return {
		signal: abort.signal,
		watch: (stream: ReadableStream<Uint8Array>) =>
			stream.pipeThrough(
				new TransformStream<Uint8Array, Uint8Array>({
					// Fail the read even if the source ignores the abort.
					start(controller) {
						abort.signal.addEventListener(
							"abort",
							() => controller.error(abort.signal.reason),
							{ once: true },
						);
					},
					transform(chunk, controller) {
						arm();
						controller.enqueue(chunk);
					},
				}),
			),
		dispose: () => clearTimeout(timer),
	};
}

function processEnvBuildDir(): string {
	return process.env.BUILD_DIR || "/tmp/build";
}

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
import {
	deploymentDeadline,
	DEPLOYMENT_TIMEOUT_MINUTES,
} from "@/services/deployment-timeout.js";
import { runningDeployments } from "@/services/lock-manager.js";
import { addLogEntry } from "@/utils/add-log-entry.js";
import { killActiveProcess } from "@/utils/exec-stream.js";

import { redisClient } from "@meetploy/cache";
import { db, getGitHubAppInstallationToken, renewLock } from "@meetploy/db";
import { logger } from "@meetploy/logger";
import { BuildLogLevel } from "@meetploy/shared/build-enums";
import { validatePloyConfig, type PloyConfig } from "@meetploy/tools/build";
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

/** An agent-protocol log line printed by the agent's shell prelude. */
const preludeLog = (level: "info" | "warning", message: string) =>
	`printf '%s\\n' '${JSON.stringify({ type: "log", level, message })}'`;

/**
 * Boat serves a fresh or resumed sandbox's home directory from a lazy FUSE
 * mount, then swaps in the hydrated disk after ~10-20s. Any process started
 * from the lazy mount that is still running at the swap (the agent's own
 * node) makes every later exec of that binary fail with ETXTBSY ("Text file
 * busy") until it exits. Wait for the swap (reporting it in the build log),
 * then re-enter the work directory on the real disk before starting the agent.
 * Without a lazy mount this is a no-op. Never `exec` the agent: the process
 * wrapper records the exit code after this command returns.
 */
/**
 * Upper bound on waiting for the lazy home mount. A cached multi-GB
 * node_modules hydrated in ~55s idle but exceeded 180s in production; writing
 * into the lazy mount instead fails installs with EIO.
 */
const HYDRATION_WAIT_SECONDS = 600;

export const AGENT_COMMAND = [
	"s=$(date +%s); n=60",
	`if grep -qs " $PWD fuse" /proc/mounts; then ${preludeLog("info", "Waiting for the build environment files to finish loading...")}`,
	// Large branch caches (e.g. multi-GB node_modules) can take minutes; report
	// progress each minute so the wait never looks stalled.
	`while grep -qs " $PWD fuse" /proc/mounts && [ $(($(date +%s) - s)) -lt ${String(HYDRATION_WAIT_SECONDS)} ]; do sleep 1; if [ $(($(date +%s) - s)) -ge $n ]; then printf '{"type":"log","level":"info","message":"Still loading build environment files (%ss)..."}\\n' $n; n=$((n + 60)); fi; done`,
	`if grep -qs " $PWD fuse" /proc/mounts; then ${preludeLog("warning", `Build environment files are still loading after ${String(HYDRATION_WAIT_SECONDS)}s; continuing, the build may be slower`)}; else printf '{"type":"log","level":"info","message":"Build environment files loaded in %ss"}\\n' $(($(date +%s) - s)); fi`,
	"fi",
	'cd "$PWD" && node build-agent.cjs job.json',
].join("; ");

/** How long one control step rides out a sandbox provider outage. */
const TRANSIENT_RETRY_MS = 180_000;

/**
 * The sandbox provider (or the control plane itself) being briefly
 * unreachable, as opposed to a request that will keep failing.
 */
export function isTransientSandboxError(error: unknown): boolean {
	if (error instanceof SandboxControlError) {
		return error.code === "unavailable" || error.code === "capacity";
	}
	return error instanceof TypeError && error.message === "fetch failed";
}

/** Retries idempotent control steps through short provider outages. */
async function retryTransient<T>(
	step: () => Promise<T>,
	signal?: AbortSignal,
): Promise<T> {
	const deadline = Date.now() + TRANSIENT_RETRY_MS;
	for (let attempt = 0; ; attempt++) {
		try {
			return await step();
		} catch (error) {
			if (
				!isTransientSandboxError(error) ||
				signal?.aborted ||
				Date.now() >= deadline
			) {
				throw error;
			}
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

function positive(name: string, fallback: number): number {
	const value = Number(process.env[name] || fallback);
	if (!Number.isSafeInteger(value) || value <= 0) {
		throw new Error(`Invalid ${name}`);
	}
	return value;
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
		with: { project: { with: { repository: true } } },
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
	const token = await getGitHubAppInstallationToken(repositoryId, {
		readOnly: true,
	});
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
		cloneUrl: deployment.project.repository.cloneUrl,
		branch: deployment.branch,
		commitSha: deployment.commitSha,
		gitToken: token,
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
	const cleanup = async () => {
		await ownsBranch();
		try {
			await control("stop");
		} catch (error) {
			// Keep the branch cache unless the sandbox itself can't be stopped.
			if (isTransientSandboxError(error)) {
				throw error;
			}
			await control("destroy");
		}
	};
	const launch: SandboxLaunchOptions = {
		keepAlive: true,
		image:
			process.env.BUILD_SANDBOX_IMAGE ||
			"ghcr.io/meetploy/ploy-build-runtime:latest",
		template: process.env.BUILD_SANDBOX_TEMPLATE || "ploy-build",
		templateSnapshotId:
			process.env.BUILD_SANDBOX_TEMPLATE_SNAPSHOT_ID || undefined,
		machineType: process.env.BUILD_SANDBOX_MACHINE_TYPE || undefined,
		ttlSeconds: deploymentBudgetMs / 1000 + 600,
		resources: {
			memoryMb: positive("BUILD_SANDBOX_MEMORY_MB", 8192),
			cpus: positive("BUILD_SANDBOX_CPUS", 2),
			pids: positive("BUILD_SANDBOX_PIDS", 512),
		},
	};
	const fingerprint = createHash("sha256")
		.update(JSON.stringify({ repositoryId, cloneUrl: job.cloneUrl, launch }))
		.digest("hex");
	const cacheKey = `build-profile:${scope.externalId}`;
	const heartbeat = setInterval(() => {
		void ownsBranch().catch(() => abort.abort());
	}, 15_000);
	heartbeat.unref();
	active.set(deploymentId, { abort, finished });
	let built = false;
	try {
		const preparing = Date.now();
		addLogEntry(
			deploymentId,
			BuildLogLevel.INFO,
			"Preparing build environment...",
		);
		// Branch ownership is held by the caller. Stop any abandoned prior attempt
		// before touching its workspace, even when the previous cleanup failed.
		await cleanup();
		if (
			deployment.clearCache ||
			(await redisClient.get(cacheKey)) !== fingerprint
		) {
			addLogEntry(
				deploymentId,
				BuildLogLevel.INFO,
				deployment.clearCache
					? "Clearing this branch's build cache; creating a fresh build environment..."
					: "No build cache for this branch yet; creating a fresh build environment...",
			);
			await retryTransient(() => call("destroy"), signal);
			await redisClient.del(cacheKey);
		} else {
			addLogEntry(
				deploymentId,
				BuildLogLevel.INFO,
				"Resuming this branch's cached build environment...",
			);
		}
		await retryTransient(() => call("launch", { launch }, 240_000), signal);
		addLogEntry(
			deploymentId,
			BuildLogLevel.INFO,
			`Build environment started in ${Math.round((Date.now() - preparing) / 1000)}s`,
		);
		await redisClient.set(cacheKey, fingerprint);
		const agent = await readFile(
			new URL("../../agent/build-agent.cjs", import.meta.url),
			"utf8",
		);
		await retryTransient(
			() =>
				call("files/write", {
					path: "build-agent.cjs",
					content: agent,
					launch,
				}),
			signal,
		);
		await retryTransient(
			() =>
				call("files/write", {
					path: "job.json",
					content: JSON.stringify(job),
					launch,
				}),
			signal,
		);
		job.gitToken = "";
		const process = (await call("processes/start", {
			command: AGENT_COMMAND,
			launch,
		}).then((r) => r.json())) as SandboxProcessInfo;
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
			)) as { process: SandboxProcessInfo | null };
			if (!state.process) {
				throw new Error("Build runtime disappeared");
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
				)) as { chunk: string; nextOffset: number };
				const bytes = Buffer.from(logs.chunk, "base64");
				if (bytes.length > 65536 || logs.nextOffset !== offset + bytes.length) {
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
					throw new Error("Build process failed");
				}
				if (pending) {
					throw new Error("Incomplete build log");
				}
				break;
			}
			await sleep(2000, undefined, { signal });
		}
		const base = processEnvBuildDir();
		await mkdir(base, { recursive: true });
		const directory = await mkdtemp(join(base, "ploy-remote-"));
		artifacts.set(deploymentId, directory);
		const response = await retryTransient(
			() =>
				call(
					"files/download",
					{
						path: "result.pack",
						maxBytes: artifactTransferLimit(artifactLimits),
					},
					timeoutMs,
				),
			signal,
		);
		if (!response.body) {
			throw new Error("Missing build artifact");
		}
		await unpackArtifact(response.body, directory, artifactLimits);
		const manifestPath = join(directory, "result.json");
		if ((await stat(manifestPath)).size > 1024 * 1024) {
			throw new Error("Build manifest too large");
		}
		const result = resultSchema.parse(
			JSON.parse(await readFile(manifestPath, "utf8")),
		);
		const ployConfig = result.ployConfig
			? validatePloyConfig(result.ployConfig as PloyConfig)
			: null;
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
			await cleanup().catch((error: unknown) => {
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
function processEnvBuildDir(): string {
	return process.env.BUILD_DIR || "/tmp/build";
}

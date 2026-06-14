import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

import { eq } from "drizzle-orm";

import { db, SandboxStatus, tables } from "@meetploy/db";
import { logger } from "@meetploy/logger";
import { createAIToken } from "@meetploy/shared";

import {
	buildImage,
	containerState,
	createVolume,
	ensureImage,
	execInContainer,
	imageExists,
	removeContainer,
	removeVolume,
	runContainer,
	SANDBOX_WORKDIR,
	shellQuote,
	spawnDockerExec,
	startContainer,
	stopContainer,
	writeFileInContainer,
} from "./docker.js";
import {
	ensureSandboxNetwork,
	isolationEnabled,
	proxyEnv,
	type SandboxNetwork,
} from "./network.js";

import type {
	ExecOptions,
	ExecResult,
	FileEntry,
	GitCheckoutOptions,
	SandboxInfo,
	SandboxLaunchOptions,
	SandboxScope,
} from "@meetploy/shared";

// The image built locally from infra/sandbox/Dockerfile.soulforge.
const SOULFORGE_IMAGE =
	process.env.SANDBOX_SOULFORGE_IMAGE ?? "ploy-soulforge:latest";
const DEFAULT_IMAGE = process.env.SANDBOX_DEFAULT_IMAGE ?? SOULFORGE_IMAGE;
const DEFAULT_SLEEP_AFTER_S = Number(process.env.SANDBOX_SLEEP_AFTER_S ?? 600);

/** Walk up from a starting dir to the monorepo root (has pnpm-workspace.yaml). */
function findRepoRoot(start: string): string | null {
	let dir = start;
	for (let i = 0; i < 12; i++) {
		if (existsSync(join(dir, "pnpm-workspace.yaml"))) {
			return dir;
		}
		const parent = dirname(dir);
		if (parent === dir) {
			break;
		}
		dir = parent;
	}
	return null;
}

/** Resolve the soulforge Dockerfile + build context, if available locally. */
function resolveSoulforgeDockerfile(): {
	dockerfile: string;
	context: string;
} | null {
	const explicit = process.env.SANDBOX_SOULFORGE_DOCKERFILE;
	const context = process.env.SANDBOX_BUILD_CONTEXT;
	if (explicit && context) {
		return { dockerfile: explicit, context };
	}
	const root = findRepoRoot(process.cwd());
	if (!root) {
		return null;
	}
	const dockerfile = join(root, "infra/sandbox/Dockerfile.soulforge");
	return existsSync(dockerfile) ? { dockerfile, context: root } : null;
}

/**
 * Ensure the image for a launch is present. The default soulforge image is
 * built from its Dockerfile when missing (so local dev "just works"); any other
 * image is pulled from a registry.
 */
export async function ensureSandboxImage(image: string): Promise<void> {
	if (await imageExists(image)) {
		return;
	}
	if (image === SOULFORGE_IMAGE) {
		const build = resolveSoulforgeDockerfile();
		if (build) {
			logger.info("Building soulforge sandbox image", { image, ...build });
			await buildImage({ ...build, tag: image });
			return;
		}
		logger.warn(
			"Soulforge image missing and Dockerfile not found; attempting pull",
			{ image },
		);
	}
	await ensureImage(image);
}
// AI tokens for sandboxes are long-lived since agent sessions can run for a while.
const AI_TOKEN_TTL_MS = Number(
	process.env.SANDBOX_AI_TOKEN_TTL_MS ?? 24 * 60 * 60 * 1000,
);

// Best-effort, in-memory store of runtime env vars set via setEnvVars().
// Applied per-exec; not persisted across control-plane restarts (prototype).
const runtimeEnv = new Map<string, Record<string, string>>();

function containerName(sandboxId: string): string {
	return `ploy-sbx-${sandboxId}`;
}

function volumeName(sandboxId: string): string {
	return `ploy-sbx-vol-${sandboxId}`;
}

/**
 * Build the environment injected into the container at launch, including AI
 * binding access using the same signed-token mechanism as the AI binding.
 */
async function buildContainerEnv(
	scope: SandboxScope,
	launch: SandboxLaunchOptions | undefined,
	isolation: SandboxNetwork | null,
): Promise<Record<string, string>> {
	const env: Record<string, string> = {
		PLOY_SANDBOX_ID: scope.externalId,
		PLOY_PROJECT_ID: scope.projectId,
		PLOY_ORGANIZATION_ID: scope.organizationId,
		// Route all egress through the filtering proxy when isolated.
		...(isolation ? proxyEnv(isolation.proxyUrl) : {}),
		...(launch?.envVars ?? {}),
	};

	// Network-reachable base of the Ploy AI proxy (e.g. the internal service's
	// /ai route). Unlike the worker AI binding it cannot use http://ai/, so the
	// URL must be reachable from inside the container (in dev typically
	// http://host.docker.internal:4003/ai).
	const aiUrl = launch?.aiUrl ?? process.env.SANDBOX_AI_URL;
	if (aiUrl) {
		// Reuse the AI binding's signed-token mechanism. The proxy verifies this
		// token, checks the org's plan, then swaps in the real gateway key.
		const aiToken =
			launch?.aiToken ??
			(await createAIToken(
				scope.projectId,
				scope.deploymentId,
				AI_TOKEN_TTL_MS,
			));
		env.PLOY_AI_URL = aiUrl;
		env.PLOY_AI_TOKEN = aiToken;
		// soulforge / claude-code style configuration (Anthropic Messages API).
		env.ANTHROPIC_BASE_URL = aiUrl;
		env.ANTHROPIC_AUTH_TOKEN = aiToken;
		env.ANTHROPIC_API_KEY = aiToken;
		// OpenAI-compatible fallback (the gateway natively speaks this).
		env.OPENAI_BASE_URL = `${aiUrl.replace(/\/$/, "")}/v1`;
		env.OPENAI_API_KEY = aiToken;
	}

	return env;
}

interface SandboxRow {
	id: string;
	externalId: string;
	containerId: string | null;
	status: SandboxStatus;
	volumeName: string;
}

/**
 * Resolve a sandbox by (projectId, externalId), launching or resuming the
 * underlying container as needed. Returns the DB row with a running container.
 */
export async function ensureRunning(
	scope: SandboxScope,
	launch?: SandboxLaunchOptions,
): Promise<SandboxRow> {
	const existing = await db.query.sandbox.findFirst({
		where: {
			projectId: { eq: scope.projectId },
			externalId: { eq: scope.externalId },
		},
	});

	const isolation = isolationEnabled() ? await ensureSandboxNetwork() : null;
	const env = await buildContainerEnv(scope, launch, isolation);
	const image = launch?.image ?? existing?.image ?? DEFAULT_IMAGE;

	if (!existing || existing.status === SandboxStatus.DESTROYED) {
		const id = existing?.id;
		return await launchNew(scope, {
			image,
			launch,
			env,
			reuseId: id,
			isolation,
		});
	}

	// Resume / ensure the container is running.
	const state = existing.containerId
		? await containerState(existing.containerId)
		: "missing";

	if (state === "running") {
		await touch(existing.id);
		return existing;
	}

	if (state === "exited" && existing.containerId) {
		await startContainer(existing.containerId);
		await db
			.update(tables.sandbox)
			.set({ status: SandboxStatus.RUNNING, lastActiveAt: new Date() })
			.where(eq(tables.sandbox.id, existing.id));
		return { ...existing, status: SandboxStatus.RUNNING };
	}

	// Container is gone but the row + volume remain — recreate against the volume.
	await ensureSandboxImage(image);
	const containerId = await runContainer({
		name: containerName(existing.id),
		image,
		volumeName: existing.volumeName,
		env,
		labels: { "ploy.sandbox": existing.id, "ploy.project": scope.projectId },
		network: isolation?.network,
		harden: isolation !== null,
	});
	await db
		.update(tables.sandbox)
		.set({
			containerId,
			status: SandboxStatus.RUNNING,
			image,
			lastActiveAt: new Date(),
		})
		.where(eq(tables.sandbox.id, existing.id));
	return { ...existing, containerId, status: SandboxStatus.RUNNING };
}

async function launchNew(
	scope: SandboxScope,
	args: {
		image: string;
		launch?: SandboxLaunchOptions;
		env: Record<string, string>;
		reuseId?: string;
		isolation: SandboxNetwork | null;
	},
): Promise<SandboxRow> {
	// Insert (or revive) the row first to obtain a stable id for naming.
	let row: SandboxRow;
	if (args.reuseId) {
		const vol = volumeName(args.reuseId);
		await createVolume(vol);
		const [updated] = await db
			.update(tables.sandbox)
			.set({
				status: SandboxStatus.PROVISIONING,
				image: args.image,
				volumeName: vol,
				lastActiveAt: new Date(),
			})
			.where(eq(tables.sandbox.id, args.reuseId))
			.returning();
		row = updated as SandboxRow;
	} else {
		const [inserted] = await db
			.insert(tables.sandbox)
			.values({
				organizationId: scope.organizationId,
				projectId: scope.projectId,
				externalId: scope.externalId,
				status: SandboxStatus.PROVISIONING,
				image: args.image,
				volumeName: "pending",
				sleepAfterS: args.launch?.sleepAfterS ?? DEFAULT_SLEEP_AFTER_S,
				keepAlive: args.launch?.keepAlive ?? false,
			})
			.returning();
		row = inserted as SandboxRow;
		const vol = volumeName(row.id);
		await createVolume(vol);
		await db
			.update(tables.sandbox)
			.set({ volumeName: vol })
			.where(eq(tables.sandbox.id, row.id));
		row.volumeName = vol;
	}

	// Remove any stale container with the same name before (re)launching.
	await removeContainer(containerName(row.id));
	await ensureSandboxImage(args.image);

	const containerId = await runContainer({
		name: containerName(row.id),
		image: args.image,
		volumeName: row.volumeName,
		env: args.env,
		labels: { "ploy.sandbox": row.id, "ploy.project": scope.projectId },
		network: args.isolation?.network,
		harden: args.isolation !== null,
	});

	await db
		.update(tables.sandbox)
		.set({
			containerId,
			status: SandboxStatus.RUNNING,
			lastActiveAt: new Date(),
		})
		.where(eq(tables.sandbox.id, row.id));

	logger.info("Sandbox launched", {
		sandboxId: row.id,
		externalId: scope.externalId,
		projectId: scope.projectId,
	});

	return { ...row, containerId, status: SandboxStatus.RUNNING };
}

/** Explicitly launch (or resume) a sandbox without running a command. */
export async function launch(
	scope: SandboxScope,
	launchOpts?: SandboxLaunchOptions,
): Promise<SandboxInfo> {
	const row = await ensureRunning(scope, launchOpts);
	return {
		id: row.id,
		externalId: row.externalId,
		status: row.status,
	};
}

/** Read current lifecycle info without launching. */
export async function info(scope: SandboxScope): Promise<SandboxInfo | null> {
	const existing = await db.query.sandbox.findFirst({
		where: {
			projectId: { eq: scope.projectId },
			externalId: { eq: scope.externalId },
		},
	});
	if (!existing) {
		return null;
	}
	return {
		id: existing.id,
		externalId: existing.externalId,
		status: existing.status,
	};
}

async function touch(sandboxId: string): Promise<void> {
	await db
		.update(tables.sandbox)
		.set({ lastActiveAt: new Date() })
		.where(eq(tables.sandbox.id, sandboxId));
}

// --- Sessions: a persistent execution context (cwd + env) within a sandbox,
// applied across exec/file calls. In-memory like runtimeEnv (prototype).
interface SessionState {
	cwd?: string;
	env: Record<string, string>;
}

const sessions = new Map<string, SessionState>();

function sessionKey(scope: SandboxScope, sessionId: string): string {
	return `${scope.projectId}:${scope.externalId}:${sessionId}`;
}

function getSession(
	scope: SandboxScope,
	sessionId: string | undefined,
): SessionState | undefined {
	return sessionId ? sessions.get(sessionKey(scope, sessionId)) : undefined;
}

function resolveEnv(
	sandboxId: string,
	session: SessionState | undefined,
	extra?: Record<string, string>,
): Record<string, string> {
	return {
		...(runtimeEnv.get(sandboxId) ?? {}),
		...(session?.env ?? {}),
		...(extra ?? {}),
	};
}

function resolveCwd(
	session: SessionState | undefined,
	optionCwd?: string,
): string {
	return optionCwd ?? session?.cwd ?? SANDBOX_WORKDIR;
}

/** Resolve a possibly-relative path against the session's working directory. */
function resolvePath(session: SessionState | undefined, path: string): string {
	if (path.startsWith("/")) {
		return path;
	}
	const cwd = session?.cwd ?? SANDBOX_WORKDIR;
	return cwd.endsWith("/") ? `${cwd}${path}` : `${cwd}/${path}`;
}

export async function createSession(
	scope: SandboxScope,
	options?: { cwd?: string; env?: Record<string, string> },
): Promise<{ sessionId: string }> {
	await ensureRunning(scope);
	const sessionId = randomUUID();
	sessions.set(sessionKey(scope, sessionId), {
		cwd: options?.cwd,
		env: { ...(options?.env ?? {}) },
	});
	return { sessionId };
}

export async function exec(
	scope: SandboxScope,
	command: string,
	options?: ExecOptions,
	launch?: SandboxLaunchOptions,
	sessionId?: string,
): Promise<ExecResult> {
	const row = await ensureRunning(scope, launch);
	if (!row.containerId) {
		throw new Error("Sandbox container not available");
	}
	const session = getSession(scope, sessionId);
	const result = await execInContainer(row.containerId, command, {
		cwd: resolveCwd(session, options?.cwd),
		env: resolveEnv(row.id, session, options?.env),
	});
	await touch(row.id);
	return {
		stdout: result.stdout,
		stderr: result.stderr,
		exitCode: result.exitCode,
		success: result.exitCode === 0,
	};
}

export async function execStream(
	scope: SandboxScope,
	command: string,
	options?: ExecOptions,
	launch?: SandboxLaunchOptions,
	sessionId?: string,
): Promise<ReadableStream<Uint8Array>> {
	const row = await ensureRunning(scope, launch);
	if (!row.containerId) {
		throw new Error("Sandbox container not available");
	}
	const session = getSession(scope, sessionId);
	const child = spawnDockerExec(row.containerId, command, {
		cwd: resolveCwd(session, options?.cwd),
		env: resolveEnv(row.id, session, options?.env),
	});
	await touch(row.id);

	return new ReadableStream<Uint8Array>({
		start(controller) {
			child.stdout.on("data", (chunk: Buffer) =>
				controller.enqueue(new Uint8Array(chunk)),
			);
			child.stderr.on("data", (chunk: Buffer) =>
				controller.enqueue(new Uint8Array(chunk)),
			);
			child.on("close", () => controller.close());
			child.on("error", (err) => controller.error(err));
		},
		cancel() {
			child.kill();
		},
	});
}

export async function writeFile(
	scope: SandboxScope,
	path: string,
	content: string,
	launch?: SandboxLaunchOptions,
	sessionId?: string,
): Promise<void> {
	const row = await ensureRunning(scope, launch);
	if (!row.containerId) {
		throw new Error("Sandbox container not available");
	}
	const session = getSession(scope, sessionId);
	await writeFileInContainer(
		row.containerId,
		resolvePath(session, path),
		content,
	);
	await touch(row.id);
}

export async function readFile(
	scope: SandboxScope,
	path: string,
	sessionId?: string,
): Promise<{ content: string }> {
	const row = await ensureRunning(scope);
	if (!row.containerId) {
		throw new Error("Sandbox container not available");
	}
	const session = getSession(scope, sessionId);
	const result = await execInContainer(
		row.containerId,
		`cat ${shellQuote(resolvePath(session, path))}`,
	);
	if (result.exitCode !== 0) {
		throw new Error(`readFile failed: ${result.stderr}`);
	}
	return { content: result.stdout };
}

export async function deleteFile(
	scope: SandboxScope,
	path: string,
	sessionId?: string,
): Promise<void> {
	const row = await ensureRunning(scope);
	if (!row.containerId) {
		throw new Error("Sandbox container not available");
	}
	const session = getSession(scope, sessionId);
	await execInContainer(
		row.containerId,
		`rm -rf ${shellQuote(resolvePath(session, path))}`,
	);
}

export async function mkdir(
	scope: SandboxScope,
	path: string,
	options?: { recursive?: boolean },
	sessionId?: string,
): Promise<void> {
	const row = await ensureRunning(scope);
	if (!row.containerId) {
		throw new Error("Sandbox container not available");
	}
	const session = getSession(scope, sessionId);
	const flag = options?.recursive === false ? "" : "-p ";
	await execInContainer(
		row.containerId,
		`mkdir ${flag}${shellQuote(resolvePath(session, path))}`,
	);
}

export async function listFiles(
	scope: SandboxScope,
	path: string,
	sessionId?: string,
): Promise<FileEntry[]> {
	const row = await ensureRunning(scope);
	if (!row.containerId) {
		throw new Error("Sandbox container not available");
	}
	const session = getSession(scope, sessionId);
	const resolved = resolvePath(session, path);
	// One entry per line: "<type>\t<name>\t<size>"
	const script = `cd ${shellQuote(resolved)} && for f in * .[!.]*; do [ -e "$f" ] || continue; if [ -d "$f" ]; then printf 'directory\\t%s\\t0\\n' "$f"; else printf 'file\\t%s\\t%s\\n' "$f" "$(wc -c < "$f")"; fi; done`;
	const result = await execInContainer(row.containerId, script);
	if (result.exitCode !== 0) {
		throw new Error(`listFiles failed: ${result.stderr}`);
	}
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

export async function gitCheckout(
	scope: SandboxScope,
	repoUrl: string,
	options?: GitCheckoutOptions,
	launch?: SandboxLaunchOptions,
	sessionId?: string,
): Promise<void> {
	const row = await ensureRunning(scope, launch);
	if (!row.containerId) {
		throw new Error("Sandbox container not available");
	}
	const session = getSession(scope, sessionId);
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
	const result = await execInContainer(row.containerId, parts.join(" "), {
		cwd: resolveCwd(session),
		env: resolveEnv(row.id, session),
	});
	if (result.exitCode !== 0) {
		throw new Error(`gitCheckout failed: ${result.stderr}`);
	}
	await touch(row.id);
}

export async function setEnvVars(
	scope: SandboxScope,
	vars: Record<string, string>,
	sessionId?: string,
): Promise<void> {
	const row = await ensureRunning(scope);
	if (sessionId) {
		const key = sessionKey(scope, sessionId);
		const session = sessions.get(key) ?? { env: {} };
		sessions.set(key, { ...session, env: { ...session.env, ...vars } });
		return;
	}
	runtimeEnv.set(row.id, { ...(runtimeEnv.get(row.id) ?? {}), ...vars });
}

export async function destroy(scope: SandboxScope): Promise<void> {
	const existing = await db.query.sandbox.findFirst({
		where: {
			projectId: { eq: scope.projectId },
			externalId: { eq: scope.externalId },
		},
	});
	if (!existing) {
		return;
	}
	if (existing.containerId) {
		await removeContainer(existing.containerId);
	}
	await removeVolume(existing.volumeName);
	runtimeEnv.delete(existing.id);
	await db
		.update(tables.sandbox)
		.set({ status: SandboxStatus.DESTROYED, containerId: null })
		.where(eq(tables.sandbox.id, existing.id));
	logger.info("Sandbox destroyed", { sandboxId: existing.id });
}

export async function stop(scope: SandboxScope): Promise<void> {
	const existing = await db.query.sandbox.findFirst({
		where: {
			projectId: { eq: scope.projectId },
			externalId: { eq: scope.externalId },
		},
	});
	if (!existing?.containerId) {
		return;
	}
	await stopContainer(existing.containerId);
	await db
		.update(tables.sandbox)
		.set({ status: SandboxStatus.STOPPED })
		.where(eq(tables.sandbox.id, existing.id));
}

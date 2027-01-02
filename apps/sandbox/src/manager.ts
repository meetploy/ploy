import { setTimeout as delay } from "node:timers/promises";

import { and, eq } from "drizzle-orm";

import {
	acquireLock,
	db,
	releaseLock,
	renewLock,
	SandboxStatus,
	tables,
} from "@meetploy/db";
import { recordPlatformOperation } from "@meetploy/instrumentation";
import { logger } from "@meetploy/logger";
import {
	aiTokenEnv,
	buildAiEnv,
	DEFAULT_IMAGE,
	DockerRuntime,
	SandboxManager,
	type LaunchPreparation,
	type SandboxRecord,
	type SandboxRuntime,
	type SandboxStore,
} from "@meetploy/sandbox-core";
import { createAIToken, isSandboxCapabilityProfile } from "@meetploy/shared";

import { resolveNativeProjectLaunch } from "./boat-project-policy.js";
import { BoatRuntime, validateBoatEnv } from "./boat-runtime.js";
import { deletionRefusals } from "./deletion-refusals.js";
import {
	ensureSandboxNetwork,
	isolationEnabled,
	proxyEnv,
	type SandboxNetwork,
} from "./network.js";
import { createPrivateProfileExecution } from "./private-profile-runtime.js";
import {
	projectSandboxPolicy,
	resolveProjectLaunch,
} from "./project-policy.js";

import type { StoredExecutionLease } from "@meetploy/sandbox-core";
import type {
	SandboxCapabilityProfile,
	SandboxLaunchOptions,
	SandboxLifecycleStatus,
	SandboxScope,
} from "@meetploy/shared";

const DEFAULT_SLEEP_AFTER_S = Number(process.env.SANDBOX_SLEEP_AFTER_S ?? 600);

/**
 * Sandbox execution backend. Defaults to "docker" (the runtime we ship);
 * admins can override with SANDBOX_PROVIDER=boat to run sandboxes on the hosted
 * Boat provider instead. "boat" is the only supported alternative for now.
 */
function createRuntime(): SandboxRuntime {
	const provider = (process.env.SANDBOX_PROVIDER ?? "docker").toLowerCase();
	if (provider === "boat") {
		logger.info("Sandbox provider: boat (hosted)");
		return new BoatRuntime({ logger, deletionRefusals });
	}
	if (provider !== "docker") {
		logger.warn(
			`Unknown SANDBOX_PROVIDER '${provider}'; falling back to 'docker'`,
		);
	}
	return new DockerRuntime({ logger });
}

export const runtime = createRuntime();
export const privateProfiles = createPrivateProfileExecution(
	runtime,
	() => manager,
	() => dbStore,
);

/** The active sandbox provider name (e.g. "docker" | "boat"). */
export const provider = runtime.name;
// AI tokens injected into sandboxes are short-lived; refreshAiTokens rewrites
// them in running sandboxes before they expire.
const AI_TOKEN_TTL_MS = Number(
	process.env.SANDBOX_AI_TOKEN_TTL_MS ?? 60 * 60 * 1000,
);
/** When each running sandbox's AI token was issued, keyed by project:externalId. */
const aiTokenIssuedAt = new Map<string, number>();

type SandboxRow = typeof tables.sandbox.$inferSelect;
// Lifecycle work spans provider round-trips that can take minutes, so it is
// fenced by a renewed lease row rather than a session lock that would pin a
// pooled connection for the whole operation.
const LIFECYCLE_LEASE_MS = 60_000;
/** Within the 30 s that platform callers wait for an answer. */
const LIFECYCLE_WAIT_MS = 20_000;
const LIFECYCLE_POLL_MS = 500;

function toRecord(row: SandboxRow): SandboxRecord {
	return {
		id: row.id,
		externalId: row.externalId,
		containerId: row.containerId,
		status: row.status as SandboxLifecycleStatus,
		volumeName: row.volumeName,
		image: row.image,
		launchPolicyKey: row.launchPolicyKey,
		protectedLease:
			row.protectedLease as unknown as StoredExecutionLease | null,
		creationAttempt: row.creationAttempt,
		destroyedReason: row.destroyedReason,
		lastActiveAt: row.lastActiveAt,
		projectId: row.projectId,
		organizationId: row.organizationId,
		sleepAfterS: row.sleepAfterS,
		keepAlive: row.keepAlive,
	};
}

/**
 * A suspend or launch that ended before its time: the machine is known and may
 * still run. One under way holds the lifecycle lease, so the sweeper skips it.
 */
function isLeftMidway(row: SandboxRow): boolean {
	return (
		row.status === SandboxStatus.PROVISIONING &&
		row.containerId !== null &&
		row.creationAttempt?.allocatedHandle !== null &&
		!row.protectedLease
	);
}

/** DB-backed persistence for the control plane. */
export const dbStore: SandboxStore = {
	async withLifecycleLock(scope, run, { wait = true } = {}) {
		const key = JSON.stringify(["sandbox", scope.projectId, scope.externalId]);
		const waitUntil = Date.now() + (wait ? LIFECYCLE_WAIT_MS : 0);
		let owner = await acquireLock(key, LIFECYCLE_LEASE_MS / 60_000);
		while (!owner && Date.now() < waitUntil) {
			await delay(LIFECYCLE_POLL_MS);
			owner = await acquireLock(key, LIFECYCLE_LEASE_MS / 60_000);
		}
		if (!owner) {
			throw new Error("Sandbox lifecycle operation in progress; retry later");
		}
		const held = owner;
		const renewal = setInterval(() => {
			renewLock(key, held).then(
				(isHeld) => {
					if (!isHeld) {
						logger.warn("Sandbox lifecycle lease lost", {
							projectId: scope.projectId,
						});
					}
				},
				(err: unknown) => {
					logger.warn("Sandbox lifecycle lease renewal failed", { err });
				},
			);
		}, LIFECYCLE_LEASE_MS / 3);
		try {
			return await run();
		} finally {
			clearInterval(renewal);
			await releaseLock(key, held).catch((err: unknown) => {
				logger.warn("Sandbox lifecycle lease release failed", { err });
			});
		}
	},
	async find(scope) {
		const row = await db.query.sandbox.findFirst({
			where: {
				projectId: { eq: scope.projectId },
				externalId: { eq: scope.externalId },
			},
		});
		return row ? toRecord(row) : null;
	},
	async create(scope, init) {
		const [row] = await db
			.insert(tables.sandbox)
			.values({
				organizationId: scope.organizationId,
				projectId: scope.projectId,
				externalId: scope.externalId,
				image: init.image,
				volumeName: init.volumeName,
				sleepAfterS: init.sleepAfterS,
				keepAlive: init.keepAlive,
			})
			.returning();
		return toRecord(row);
	},
	async update(id, patch) {
		// Automatic retirement is not activity; keep the real last-active time.
		const set: Partial<typeof tables.sandbox.$inferInsert> =
			patch.destroyedReason ? {} : { lastActiveAt: new Date() };
		if (patch.status !== undefined) {
			set.status = patch.status as SandboxStatus;
			set.destroyedReason =
				patch.status === "destroyed" ? (patch.destroyedReason ?? null) : null;
		}
		if (patch.containerId !== undefined) {
			set.containerId = patch.containerId;
		}
		if (patch.launchPolicyKey !== undefined) {
			set.launchPolicyKey = patch.launchPolicyKey;
		}
		if (patch.creationAttempt !== undefined) {
			set.creationAttempt = patch.creationAttempt;
		}
		if (patch.image !== undefined) {
			set.image = patch.image;
		}
		if (patch.volumeName !== undefined) {
			set.volumeName = patch.volumeName;
		}
		if (patch.sleepAfterS !== undefined) {
			set.sleepAfterS = patch.sleepAfterS;
		}
		if (patch.keepAlive !== undefined) {
			set.keepAlive = patch.keepAlive;
		}
		const [row] = await db
			.update(tables.sandbox)
			.set(set)
			.where(eq(tables.sandbox.id, id))
			.returning();
		return toRecord(row);
	},
	async touch(id) {
		await db
			.update(tables.sandbox)
			.set({ lastActiveAt: new Date() })
			.where(eq(tables.sandbox.id, id));
	},
	runs: {
		async touch(id) {
			const rows = await db
				.update(tables.sandbox)
				.set({ lastActiveAt: new Date() })
				.where(
					and(
						eq(tables.sandbox.id, id),
						eq(tables.sandbox.status, SandboxStatus.RUNNING),
					),
				)
				.returning({ id: tables.sandbox.id });
			return rows.length > 0;
		},
		async moveStatus(id, from, to, only) {
			const rows = await db
				.update(tables.sandbox)
				.set({ status: to as SandboxStatus })
				.where(
					and(
						eq(tables.sandbox.id, id),
						eq(tables.sandbox.status, from as SandboxStatus),
						only && eq(tables.sandbox.lastActiveAt, only.lastActiveAt),
					),
				)
				.returning({ id: tables.sandbox.id });
			return rows.length > 0;
		},
	},
	async listIdle() {
		// The number of running sandboxes is bounded, so fetch them and apply the
		// per-sandbox `sleepAfterS` cutoff in JS rather than a column-expression
		// SQL comparison. keepAlive sandboxes are never suspended.
		const rows = await db.query.sandbox.findMany({
			where: {
				status: { in: [SandboxStatus.RUNNING, SandboxStatus.PROVISIONING] },
				keepAlive: false,
			},
		});
		const now = Date.now();
		return rows
			.filter(
				(row) =>
					now - row.lastActiveAt.getTime() >= row.sleepAfterS * 1000 &&
					(row.status === SandboxStatus.RUNNING || isLeftMidway(row)),
			)
			.map(toRecord);
	},
};

/**
 * Build the env injected into the container at launch, and the AI credentials,
 * which go to the secret env file rather than the launch env (a hosted provider
 * stores launch env). Includes the egress-proxy env when network isolation is
 * on.
 */
export async function buildContainerEnv(
	scope: SandboxScope,
	launch: SandboxLaunchOptions | undefined,
	isolation: SandboxNetwork | null,
): Promise<LaunchPreparation> {
	const env: Record<string, string> = {
		PLOY_SANDBOX_ID: scope.externalId,
		PLOY_PROJECT_ID: scope.projectId,
		PLOY_ORGANIZATION_ID: scope.organizationId,
		...(isolation ? proxyEnv(isolation.proxyUrl) : {}),
		...(launch?.envVars ?? {}),
	};
	const secretEnv: Record<string, string> = {};
	const privateEnvOverrides: string[] = [];
	if (scope.externalId.startsWith("ploy-build:") && runtime.name === "boat") {
		// Boat prepends its stock toolchain even to an explicit launch PATH.
		// Restore build defaults after command-shell initialization instead.
		const buildEnv = {
			HOME: "/home/user",
			ASDF_DATA_DIR: "/home/user/.asdf",
			PATH: "/home/user/.asdf/bin:/home/user/.asdf/shims:/usr/local/bin:/usr/bin:/bin",
			// Boat's lazy filesystem can change pnpm's hard-link-based store probe
			// between install and add. Use one absolute store across both commands.
			npm_config_store_dir: "/home/user/.local/share/pnpm/store",
		};
		Object.assign(env, buildEnv);
		privateEnvOverrides.push(...Object.keys(buildEnv));
	}

	const aiUrl = launch?.aiUrl ?? process.env.SANDBOX_AI_URL;
	if (
		aiUrl &&
		!scope.externalId.startsWith("ploy-build:") &&
		!(await hasProjectSandboxPolicy(scope))
	) {
		// Only auto-mint AI creds for projects that opted into AI (same gate as the
		// AI binding) — otherwise a sandbox could reach the gateway for a project
		// that intentionally omitted `ai: true`. An explicit launch token (from the
		// authenticated management API) is trusted as-is.
		const aiToken = launch?.aiToken ?? (await mintAiToken(scope));
		if (aiToken) {
			Object.assign(env, buildAiEnv(aiUrl));
			Object.assign(secretEnv, aiTokenEnv(aiToken));
		}
	}

	// Hosted providers retain launch configuration. Keep customer-supplied env
	// (which may contain credentials) in private files alongside AI tokens.
	if (runtime.name === "boat") {
		validateBoatEnv(env);
		return { env: {}, privateEnv: env, privateEnvOverrides, secretEnv };
	}
	return { env, secretEnv };
}

/** Mint an AI token for a project that opted into AI, else undefined. */
async function mintAiToken(
	scope: Pick<
		SandboxScope,
		"projectId" | "externalId" | "deploymentId" | "organizationId"
	>,
): Promise<string | undefined> {
	if (
		scope.externalId.startsWith("ploy-build:") ||
		(await hasProjectSandboxPolicy(scope))
	) {
		return undefined;
	}
	const project = await db.query.project.findFirst({
		where: { id: { eq: scope.projectId } },
		columns: { ai: true },
	});
	if (!project?.ai) {
		return undefined;
	}
	aiTokenIssuedAt.set(`${scope.projectId}:${scope.externalId}`, Date.now());
	return await createAIToken(
		scope.projectId,
		scope.deploymentId,
		AI_TOKEN_TTL_MS,
	);
}

/**
 * Re-mint AI tokens past half their lifetime in running sandboxes and rewrite
 * them into each sandbox's secret env file, so agents keep working with
 * short-lived tokens. Sandboxes that wake later get a fresh token at launch.
 */
export async function refreshAiTokens(): Promise<number> {
	if (!process.env.SANDBOX_AI_URL) {
		return 0;
	}
	const rows = await db.query.sandbox.findMany({
		where: { status: { eq: SandboxStatus.RUNNING } },
	});
	let refreshed = 0;
	for (const row of rows) {
		const key = `${row.projectId}:${row.externalId}`;
		const issuedAt = aiTokenIssuedAt.get(key) ?? 0;
		if (
			row.protectedLease ||
			!row.containerId ||
			Date.now() - issuedAt < AI_TOKEN_TTL_MS / 2
		) {
			continue;
		}
		try {
			const token = await mintAiToken(row);
			if (token) {
				await manager.writeSecretEnv(row.containerId, aiTokenEnv(token));
				refreshed++;
			}
		} catch (error) {
			logger.warn("Failed to refresh sandbox AI token", {
				sandboxId: row.id,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
	return refreshed;
}

async function prepareLaunch(
	scope: SandboxScope,
	launch: SandboxLaunchOptions | undefined,
): Promise<LaunchPreparation> {
	const existing = await dbStore.find(scope);
	if (existing?.protectedLease) {
		return {
			env: {
				PLOY_SANDBOX_ID: scope.externalId,
				PLOY_PROJECT_ID: scope.projectId,
				PLOY_ORGANIZATION_ID: scope.organizationId,
			},
		};
	}
	// Docker-level network isolation only applies to the Docker runtime; hosted
	// providers handle isolation themselves.
	const isBuild = scope.externalId.startsWith("ploy-build:");
	if (isBuild && runtime.name === "boat" && !launch?.templateSnapshotId) {
		throw new Error("Build template snapshot pin is required");
	}
	if (isBuild && runtime.name === "docker" && !isolationEnabled()) {
		throw new Error("Build sandboxes require network isolation");
	}
	const isolation =
		runtime.name === "docker" && isolationEnabled()
			? await ensureSandboxNetwork(scope)
			: null;
	const preparedEnv = await buildContainerEnv(scope, launch, isolation);
	return {
		...preparedEnv,
		network: isolation?.network,
		harden: isolation !== null,
	};
}

export const manager = new SandboxManager({
	store: dbStore,
	recordPlatformOperation,
	protectedOperations: privateProfiles.operations,
	prepareLaunch,
	runtime,
	defaultImage: DEFAULT_IMAGE,
	resolveLaunch: resolveConfiguredProjectLaunch,
	defaultSleepAfterS: DEFAULT_SLEEP_AFTER_S,
	logger,
	logExec:
		process.env.SANDBOX_LOG_EXEC === "1" ||
		process.env.SANDBOX_LOG_EXEC === "true",
});

export const ensureRunning = manager.ensureRunning.bind(manager);
export const launch = manager.launch.bind(manager);
export const info = manager.info.bind(manager);
export const createSession = manager.createSession.bind(manager);
export const exec = manager.exec.bind(manager);
export const execStream = manager.execStream.bind(manager);
export const writeFile = manager.writeFile.bind(manager);
export const readFile = manager.readFile.bind(manager);
export const deleteFile = manager.deleteFile.bind(manager);
export const mkdir = manager.mkdir.bind(manager);
export const listFiles = manager.listFiles.bind(manager);
export const gitCheckout = manager.gitCheckout.bind(manager);
export const setEnvVars = manager.setEnvVars.bind(manager);
export const startProcess = manager.startProcess.bind(manager);
export const listProcesses = manager.listProcesses.bind(manager);
export const getProcess = manager.getProcess.bind(manager);
export const getProcessLogs = manager.getProcessLogs.bind(manager);
export const streamProcessLogs = manager.streamProcessLogs.bind(manager);
export const killProcess = manager.killProcess.bind(manager);
export const destroy = manager.destroy.bind(manager);
export const stop = manager.stop.bind(manager);
export const suspendIdle = manager.suspendIdle.bind(manager);
async function hasProjectSandboxPolicy(
	scope: Pick<SandboxScope, "projectId" | "organizationId">,
): Promise<boolean> {
	const configured = projectSandboxPolicy(scope);
	const stored = await db.query.sandboxProjectPolicy.findFirst({
		where: { projectId: scope.projectId },
	});
	if (stored && stored.organizationId !== scope.organizationId) {
		throw new Error("Sandbox policy organization ownership changed");
	}
	return Boolean(configured || stored);
}
export async function resolveBaseProjectLaunch(
	scope: SandboxScope,
	launch: SandboxLaunchOptions | undefined,
	existing: SandboxRecord | null,
): Promise<SandboxLaunchOptions | undefined> {
	if (scope.externalId.startsWith("ploy-build:")) {
		return launch;
	}
	const stored = await db.query.sandboxProjectPolicy.findFirst({
		where: { projectId: scope.projectId },
	});
	if (stored?.provider === "boat") {
		if (projectSandboxPolicy(scope)) {
			throw new Error(
				"Native recipe conflicts with the operator environment policy",
			);
		}
		return await resolveNativeProjectLaunch(
			scope,
			launch,
			existing,
			runtime.name,
			stored,
			db,
		);
	}
	if (stored && (!stored.image || stored.provider !== "docker")) {
		throw new Error(
			"Project recipe requires provider-native verification before execution",
		);
	}
	if (stored && !isSandboxCapabilityProfile(stored.capabilityProfile)) {
		throw new Error("Unsupported stored sandbox capability profile");
	}
	return resolveProjectLaunch(
		scope,
		launch,
		existing,
		runtime.name,
		process.env.SANDBOX_PROJECT_POLICIES,
		stored
			? {
					...stored,
					image: stored.image!,
					capabilityProfile:
						stored.capabilityProfile as SandboxCapabilityProfile,
				}
			: undefined,
	);
}
export async function resolveConfiguredProjectLaunch(
	scope: SandboxScope,
	launch: SandboxLaunchOptions | undefined,
	existing: SandboxRecord | null,
): Promise<SandboxLaunchOptions | undefined> {
	return await privateProfiles.resolveLease(
		scope,
		existing,
		await resolveBaseProjectLaunch(scope, launch, existing),
	);
}

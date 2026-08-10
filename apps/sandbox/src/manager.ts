import { eq } from "drizzle-orm";

import { db, SandboxStatus, tables } from "@meetploy/db";
import { logger } from "@meetploy/logger";
import {
	buildAiEnv,
	DEFAULT_IMAGE,
	ensureSandboxImage,
	SandboxManager,
	type LaunchPreparation,
	type SandboxRecord,
	type SandboxStore,
} from "@meetploy/sandbox-core";
import { createAIToken } from "@meetploy/shared";

import {
	ensureSandboxNetwork,
	isolationEnabled,
	proxyEnv,
	type SandboxNetwork,
} from "./network.js";

import type {
	SandboxLaunchOptions,
	SandboxLifecycleStatus,
	SandboxScope,
} from "@meetploy/shared";

const DEFAULT_SLEEP_AFTER_S = Number(process.env.SANDBOX_SLEEP_AFTER_S ?? 600);
// AI tokens for sandboxes are long-lived since agent sessions can run for a while.
const AI_TOKEN_TTL_MS = Number(
	process.env.SANDBOX_AI_TOKEN_TTL_MS ?? 24 * 60 * 60 * 1000,
);

type SandboxRow = typeof tables.sandbox.$inferSelect;

function toRecord(row: SandboxRow): SandboxRecord {
	return {
		id: row.id,
		externalId: row.externalId,
		containerId: row.containerId,
		status: row.status as SandboxLifecycleStatus,
		volumeName: row.volumeName,
		image: row.image,
		lastActiveAt: row.lastActiveAt,
	};
}

/** DB-backed persistence for the control plane. */
const dbStore: SandboxStore = {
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
		const set: Partial<typeof tables.sandbox.$inferInsert> = {
			lastActiveAt: new Date(),
		};
		if (patch.status !== undefined) {
			set.status = patch.status as SandboxStatus;
		}
		if (patch.containerId !== undefined) {
			set.containerId = patch.containerId;
		}
		if (patch.image !== undefined) {
			set.image = patch.image;
		}
		if (patch.volumeName !== undefined) {
			set.volumeName = patch.volumeName;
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
	async listIdle() {
		// The number of running sandboxes is bounded, so fetch them and apply the
		// per-sandbox `sleepAfterS` cutoff in JS rather than a column-expression
		// SQL comparison. keepAlive sandboxes are never suspended.
		const rows = await db.query.sandbox.findMany({
			where: {
				status: { eq: SandboxStatus.RUNNING },
				keepAlive: false,
			},
		});
		const now = Date.now();
		return rows
			.filter(
				(row) => now - row.lastActiveAt.getTime() >= row.sleepAfterS * 1000,
			)
			.map(toRecord);
	},
};

/**
 * Build the env injected into the container at launch, including AI binding
 * access (same signed-token mechanism as the AI binding) and the egress-proxy
 * env when network isolation is on.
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
		...(isolation ? proxyEnv(isolation.proxyUrl) : {}),
		...(launch?.envVars ?? {}),
	};

	const aiUrl = launch?.aiUrl ?? process.env.SANDBOX_AI_URL;
	if (aiUrl) {
		// Only auto-mint AI creds for projects that opted into AI (same gate as the
		// AI binding) — otherwise a sandbox could reach the gateway for a project
		// that intentionally omitted `ai: true`. An explicit launch token (from the
		// authenticated management API) is trusted as-is.
		let aiToken = launch?.aiToken;
		if (!aiToken) {
			const project = await db.query.project.findFirst({
				where: { id: { eq: scope.projectId } },
				columns: { ai: true },
			});
			if (project?.ai) {
				aiToken = await createAIToken(
					scope.projectId,
					scope.deploymentId,
					AI_TOKEN_TTL_MS,
				);
			}
		}
		if (aiToken) {
			Object.assign(env, buildAiEnv(aiUrl, aiToken));
		}
	}

	return env;
}

async function prepareLaunch(
	scope: SandboxScope,
	launch: SandboxLaunchOptions | undefined,
): Promise<LaunchPreparation> {
	const isolation = isolationEnabled()
		? await ensureSandboxNetwork(scope)
		: null;
	const env = await buildContainerEnv(scope, launch, isolation);
	return { env, network: isolation?.network, harden: isolation !== null };
}

export const manager = new SandboxManager({
	store: dbStore,
	prepareLaunch,
	ensureImage: (image) => ensureSandboxImage(image, logger),
	defaultImage: DEFAULT_IMAGE,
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

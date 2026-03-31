import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { getLitestreamEnvironment } from "@/config/env.js";
import { generateLitestreamConfig } from "@/config/generator.js";

import { BackupStatus, db, eq, sql, tables } from "@meetploy/db";
import { logger } from "@meetploy/logger";

const CONFIG_DIR =
	process.env.LITESTREAM_CONFIG_DIR ?? "/tmp/litestream-configs";
const LITESTREAM_BINARY = process.env.LITESTREAM_BINARY ?? "litestream";

let runningProcess: ChildProcess | null = null;
let stopRequested = false;

function getConfigPath(): string {
	return join(CONFIG_DIR, "global.yml");
}

async function listOrganizationIdsWithDatabases(): Promise<string[]> {
	const databases = await db.query.database.findMany({
		columns: { organizationId: true },
	});

	return Array.from(
		new Set(databases.map((database) => database.organizationId)),
	);
}

async function upsertBackupRows(
	organizationIds: string[],
	update: {
		status: BackupStatus;
		processId?: number | null;
		lastHeartbeat?: Date;
		lastError?: string | null;
		lastErrorAt?: Date | null;
		configVersion?: ReturnType<typeof sql>;
	},
): Promise<void> {
	if (organizationIds.length === 0) {
		return;
	}

	await db
		.insert(tables.organizationBackup)
		.values(
			organizationIds.map((organizationId) => ({
				organizationId,
				status: update.status,
				processId: update.processId ?? null,
				lastHeartbeat: update.lastHeartbeat,
				lastError: update.lastError ?? null,
				lastErrorAt: update.lastErrorAt ?? null,
			})),
		)
		.onConflictDoUpdate({
			target: tables.organizationBackup.organizationId,
			set: {
				status: update.status,
				processId: update.processId ?? null,
				lastHeartbeat: update.lastHeartbeat,
				lastError: update.lastError ?? null,
				lastErrorAt: update.lastErrorAt ?? null,
				...(update.configVersion
					? { configVersion: update.configVersion }
					: {}),
				updatedAt: new Date(),
			},
		});
}

async function markMissingOrganizationsInactive(
	activeOrganizationIds: string[],
): Promise<void> {
	const activeSet = new Set(activeOrganizationIds);
	const trackedRows = await db.query.organizationBackup.findMany({
		columns: { organizationId: true },
	});

	for (const row of trackedRows) {
		if (!activeSet.has(row.organizationId)) {
			await db
				.update(tables.organizationBackup)
				.set({
					status: BackupStatus.INACTIVE,
					processId: null,
					lastError: null,
					lastErrorAt: null,
				})
				.where(
					eq(tables.organizationBackup.organizationId, row.organizationId),
				);
		}
	}
}

export function isProcessRunning(): boolean {
	return runningProcess !== null && runningProcess.exitCode === null;
}

export async function startBackupProcess(): Promise<void> {
	if (isProcessRunning()) {
		logger.debug("Backup process already running");
		return;
	}

	const organizationIds = await listOrganizationIdsWithDatabases();

	if (organizationIds.length === 0) {
		logger.info("No databases found, skipping backup startup");
		return;
	}

	const configContent = generateLitestreamConfig();
	const configPath = getConfigPath();

	if (!existsSync(CONFIG_DIR)) {
		mkdirSync(CONFIG_DIR, { recursive: true });
	}

	writeFileSync(configPath, configContent);
	stopRequested = false;

	await upsertBackupRows(organizationIds, {
		status: BackupStatus.STARTING,
		lastError: null,
		lastErrorAt: null,
	});
	await markMissingOrganizationsInactive(organizationIds);

	const litestreamProcess = spawn(
		LITESTREAM_BINARY,
		["replicate", "-config", configPath],
		{
			env: getLitestreamEnvironment(),
			stdio: ["ignore", "pipe", "pipe"],
		},
	);

	litestreamProcess.stdout.on("data", (data: Buffer) => {
		logger.debug("Litestream stdout", {
			data: data.toString().trim(),
		});
	});

	litestreamProcess.stderr.on("data", (data: Buffer) => {
		const message = data.toString().trim();
		if (message.includes("error") || message.includes("Error")) {
			logger.warn("Litestream stderr", { data: message });
		} else {
			logger.debug("Litestream stderr", { data: message });
		}
	});

	litestreamProcess.on("exit", (code) => {
		void (async () => {
			runningProcess = null;
			const organizationIds = await listOrganizationIdsWithDatabases();
			const shouldMarkInactive = stopRequested || code === 0;
			const status = shouldMarkInactive
				? BackupStatus.INACTIVE
				: BackupStatus.ERROR;
			const lastError = shouldMarkInactive
				? null
				: `Process exited with code ${String(code)}`;

			logger.info("Litestream process exited", { code, status });

			try {
				await upsertBackupRows(organizationIds, {
					status,
					processId: null,
					lastError,
					lastErrorAt: lastError ? new Date() : null,
				});
				await markMissingOrganizationsInactive(organizationIds);
			} catch (error) {
				logger.error("Failed to update backup status on exit", {
					error: error instanceof Error ? error.message : String(error),
				});
			}

			stopRequested = false;
		})();
	});

	litestreamProcess.on("error", (error) => {
		void (async () => {
			runningProcess = null;
			const organizationIds = await listOrganizationIdsWithDatabases();

			logger.error("Litestream process error", {
				error: error.message,
			});

			try {
				await upsertBackupRows(organizationIds, {
					status: BackupStatus.ERROR,
					processId: null,
					lastError: error.message,
					lastErrorAt: new Date(),
				});
				await markMissingOrganizationsInactive(organizationIds);
			} catch (dbError) {
				logger.error("Failed to update backup status on error", {
					error: dbError instanceof Error ? dbError.message : String(dbError),
				});
			}
		})();
	});

	runningProcess = litestreamProcess;

	await upsertBackupRows(organizationIds, {
		status: BackupStatus.ACTIVE,
		processId: litestreamProcess.pid ?? null,
		lastHeartbeat: new Date(),
		lastError: null,
		lastErrorAt: null,
		configVersion: sql`config_version + 1`,
	});

	logger.info("Started litestream backup process", {
		pid: litestreamProcess.pid,
		organizationCount: organizationIds.length,
	});
}

export async function stopBackupProcess(): Promise<void> {
	const proc = runningProcess;
	const organizationIds = await listOrganizationIdsWithDatabases();

	if (proc && proc.exitCode === null) {
		stopRequested = true;
		await upsertBackupRows(organizationIds, {
			status: BackupStatus.STOPPING,
			processId: proc.pid ?? null,
		});

		proc.kill("SIGTERM");

		await new Promise<void>((resolve) => {
			const timeout = setTimeout(() => {
				if (proc.exitCode === null) {
					proc.kill("SIGKILL");
				}
				resolve();
			}, 5000);

			proc.once("exit", () => {
				clearTimeout(timeout);
				resolve();
			});
		});

		runningProcess = null;
	}

	await upsertBackupRows(organizationIds, {
		status: BackupStatus.INACTIVE,
		processId: null,
		lastError: null,
		lastErrorAt: null,
	});
	await markMissingOrganizationsInactive(organizationIds);
	stopRequested = false;

	logger.info("Stopped backup process");
}

export async function restartBackupProcess(): Promise<void> {
	await stopBackupProcess();
	await startBackupProcess();
}

export async function updateHeartbeat(): Promise<void> {
	if (!isProcessRunning()) {
		return;
	}

	const organizationIds = await listOrganizationIdsWithDatabases();
	await upsertBackupRows(organizationIds, {
		status: BackupStatus.ACTIVE,
		processId: runningProcess?.pid ?? null,
		lastHeartbeat: new Date(),
	});
	await markMissingOrganizationsInactive(organizationIds);
}

export async function stopAllProcesses(): Promise<void> {
	if (runningProcess) {
		logger.info("Stopping backup process");
		await stopBackupProcess();
	}
}

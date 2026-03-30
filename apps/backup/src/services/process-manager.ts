import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { getLitestreamEnvironment } from "@/config/env.js";
import { generateLitestreamConfig } from "@/config/generator.js";
import {
	cleanupOrganizationDatabaseView,
	syncOrganizationDatabaseView,
} from "@/services/database-view.js";

import { BackupStatus, db, eq, sql, tables } from "@meetploy/db";
import { logger } from "@meetploy/logger";

const CONFIG_DIR =
	process.env.LITESTREAM_CONFIG_DIR ?? "/tmp/litestream-configs";
const LITESTREAM_BINARY = process.env.LITESTREAM_BINARY ?? "litestream";

const runningProcesses = new Map<string, ChildProcess>();

export function getConfigPath(organizationId: string): string {
	return join(CONFIG_DIR, `${organizationId}.yml`);
}

export function isProcessRunning(organizationId: string): boolean {
	const proc = runningProcesses.get(organizationId);
	return proc !== undefined && proc.exitCode === null;
}

export async function startBackupProcess(
	organizationId: string,
): Promise<void> {
	if (isProcessRunning(organizationId)) {
		logger.debug("Backup process already running", { organizationId });
		return;
	}

	const databases = await db.query.database.findMany({
		where: { organizationId },
		columns: { id: true },
	});

	if (databases.length === 0) {
		logger.info("No databases for organization, skipping backup", {
			organizationId,
		});
		return;
	}

	const databaseViewDir = syncOrganizationDatabaseView(
		organizationId,
		databases.map((database) => database.id),
	);
	const configContent = generateLitestreamConfig(
		organizationId,
		databaseViewDir,
	);
	const configPath = getConfigPath(organizationId);

	if (!existsSync(CONFIG_DIR)) {
		mkdirSync(CONFIG_DIR, { recursive: true });
	}

	writeFileSync(configPath, configContent);

	await db
		.insert(tables.organizationBackup)
		.values({
			organizationId,
			status: BackupStatus.STARTING,
		})
		.onConflictDoUpdate({
			target: tables.organizationBackup.organizationId,
			set: {
				status: BackupStatus.STARTING,
				updatedAt: new Date(),
			},
		});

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
			organizationId,
			data: data.toString().trim(),
		});
	});

	litestreamProcess.stderr.on("data", (data: Buffer) => {
		const message = data.toString().trim();
		if (message.includes("error") || message.includes("Error")) {
			logger.warn("Litestream stderr", { organizationId, data: message });
		} else {
			logger.debug("Litestream stderr", { organizationId, data: message });
		}
	});

	litestreamProcess.on("exit", (code) => {
		void (async () => {
			logger.info("Litestream process exited", { organizationId, code });
			runningProcesses.delete(organizationId);

			try {
				await db
					.update(tables.organizationBackup)
					.set({
						status: code === 0 ? BackupStatus.INACTIVE : BackupStatus.ERROR,
						processId: null,
						lastError:
							code !== 0 ? `Process exited with code ${String(code)}` : null,
						lastErrorAt: code !== 0 ? new Date() : undefined,
					})
					.where(eq(tables.organizationBackup.organizationId, organizationId));
			} catch (error) {
				logger.error("Failed to update backup status on exit", {
					organizationId,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		})();
	});

	litestreamProcess.on("error", (error) => {
		void (async () => {
			logger.error("Litestream process error", {
				organizationId,
				error: error.message,
			});
			runningProcesses.delete(organizationId);

			try {
				await db
					.update(tables.organizationBackup)
					.set({
						status: BackupStatus.ERROR,
						processId: null,
						lastError: error.message,
						lastErrorAt: new Date(),
					})
					.where(eq(tables.organizationBackup.organizationId, organizationId));
			} catch (dbError) {
				logger.error("Failed to update backup status on error", {
					organizationId,
					error: dbError instanceof Error ? dbError.message : String(dbError),
				});
			}
		})();
	});

	runningProcesses.set(organizationId, litestreamProcess);

	await db
		.update(tables.organizationBackup)
		.set({
			status: BackupStatus.ACTIVE,
			processId: litestreamProcess.pid ?? null,
			lastHeartbeat: new Date(),
			configVersion: sql`config_version + 1`,
		})
		.where(eq(tables.organizationBackup.organizationId, organizationId));

	logger.info("Started litestream backup process", {
		organizationId,
		pid: litestreamProcess.pid,
		databaseCount: databases.length,
	});
}

export async function stopBackupProcess(organizationId: string): Promise<void> {
	const proc = runningProcesses.get(organizationId);

	if (proc && proc.exitCode === null) {
		await db
			.update(tables.organizationBackup)
			.set({
				status: BackupStatus.STOPPING,
			})
			.where(eq(tables.organizationBackup.organizationId, organizationId));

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

		runningProcesses.delete(organizationId);
	}

	await db
		.update(tables.organizationBackup)
		.set({
			status: BackupStatus.INACTIVE,
			processId: null,
		})
		.where(eq(tables.organizationBackup.organizationId, organizationId));

	cleanupOrganizationDatabaseView(organizationId);

	logger.info("Stopped backup process", { organizationId });
}

export async function restartBackupProcess(
	organizationId: string,
): Promise<void> {
	await stopBackupProcess(organizationId);
	await startBackupProcess(organizationId);
}

export async function updateHeartbeat(organizationId: string): Promise<void> {
	if (!isProcessRunning(organizationId)) {
		return;
	}

	await db
		.update(tables.organizationBackup)
		.set({
			lastHeartbeat: new Date(),
		})
		.where(eq(tables.organizationBackup.organizationId, organizationId));
}

export async function stopAllProcesses(): Promise<void> {
	const stopPromises: Promise<void>[] = [];

	for (const [orgId] of runningProcesses) {
		logger.info("Stopping backup process", { organizationId: orgId });
		stopPromises.push(stopBackupProcess(orgId));
	}

	await Promise.all(stopPromises);
	runningProcesses.clear();
}

export function getRunningProcessIds(): string[] {
	return Array.from(runningProcesses.keys());
}

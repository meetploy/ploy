import { execSync, spawn } from "node:child_process";
import { existsSync, renameSync, unlinkSync } from "node:fs";
import { join } from "node:path";

import { getBackupPath } from "@/config/generator.js";

import { db, eq, RestoreStatus, tables } from "@meetploy/db";
import { logger } from "@meetploy/logger";

import { restartBackupProcess, stopBackupProcess } from "./process-manager.js";

const LITESTREAM_BINARY = process.env.LITESTREAM_BINARY || "litestream";
const DB_STORAGE_DIR = process.env.DB_STORAGE_DIR || "/tmp/ploy-db-storage";

export interface RestoreOptions {
	restoreId: string;
	databaseId: string;
	organizationId: string;
	snapshotId?: string;
	targetTimestamp?: Date;
}

function getDatabasePath(databaseId: string): string {
	return join(DB_STORAGE_DIR, "databases", databaseId, "default.db");
}

export async function executeRestore(options: RestoreOptions): Promise<void> {
	const { restoreId, databaseId, organizationId, targetTimestamp } = options;

	logger.info("Starting database restore", {
		restoreId,
		databaseId,
		organizationId,
	});

	try {
		await db
			.update(tables.databaseRestore)
			.set({
				status: RestoreStatus.IN_PROGRESS,
			})
			.where(eq(tables.databaseRestore.id, restoreId));

		await stopBackupProcess(organizationId);

		const dbPath = getDatabasePath(databaseId);
		const backupDbPath = `${dbPath}.backup`;
		const restoreTempPath = `${dbPath}.restore`;

		if (existsSync(dbPath)) {
			renameSync(dbPath, backupDbPath);
		}

		try {
			const replicaUrl = getBackupPath(organizationId, databaseId);
			const args = ["restore", "-o", restoreTempPath];

			if (targetTimestamp) {
				args.push("-timestamp", targetTimestamp.toISOString());
			}

			args.push(replicaUrl);

			logger.info("Executing litestream restore", {
				restoreId,
				args: args.join(" "),
			});

			await new Promise<void>((resolve, reject) => {
				const proc = spawn(LITESTREAM_BINARY, args, {
					env: {
						...process.env,
						LITESTREAM_ACCESS_KEY_ID: process.env.S3_ACCESS_KEY_ID,
						LITESTREAM_SECRET_ACCESS_KEY: process.env.S3_SECRET_ACCESS_KEY,
					},
					stdio: ["ignore", "pipe", "pipe"],
				});

				let stderr = "";

				proc.stderr?.on("data", (data: Buffer) => {
					stderr += data.toString();
				});

				proc.on("exit", (code) => {
					if (code === 0) {
						resolve();
					} else {
						reject(new Error(`Litestream restore failed: ${stderr}`));
					}
				});

				proc.on("error", reject);
			});

			if (existsSync(restoreTempPath)) {
				renameSync(restoreTempPath, dbPath);
			} else {
				throw new Error("Restore file not created");
			}

			if (existsSync(backupDbPath)) {
				unlinkSync(backupDbPath);
			}

			await db
				.update(tables.databaseRestore)
				.set({
					status: RestoreStatus.COMPLETED,
					completedAt: new Date(),
				})
				.where(eq(tables.databaseRestore.id, restoreId));

			logger.info("Database restore completed", { restoreId, databaseId });
		} catch (restoreError) {
			if (existsSync(backupDbPath)) {
				if (existsSync(dbPath)) {
					unlinkSync(dbPath);
				}
				renameSync(backupDbPath, dbPath);
			}

			throw restoreError;
		}

		await restartBackupProcess(organizationId);
	} catch (error) {
		const errorMessage = error instanceof Error ? error.message : String(error);

		logger.error("Database restore failed", {
			restoreId,
			databaseId,
			error: errorMessage,
		});

		await db
			.update(tables.databaseRestore)
			.set({
				status: RestoreStatus.FAILED,
				errorMessage,
			})
			.where(eq(tables.databaseRestore.id, restoreId));

		try {
			await restartBackupProcess(organizationId);
		} catch (restartError) {
			logger.error("Failed to restart backup after failed restore", {
				organizationId,
				error:
					restartError instanceof Error
						? restartError.message
						: String(restartError),
			});
		}

		throw error;
	}
}

export function listGenerations(
	organizationId: string,
	databaseId: string,
): string[] {
	const replicaUrl = getBackupPath(organizationId, databaseId);

	try {
		const output = execSync(`${LITESTREAM_BINARY} generations ${replicaUrl}`, {
			env: {
				...process.env,
				LITESTREAM_ACCESS_KEY_ID: process.env.S3_ACCESS_KEY_ID,
				LITESTREAM_SECRET_ACCESS_KEY: process.env.S3_SECRET_ACCESS_KEY,
			},
			encoding: "utf-8",
		});

		const lines = output.trim().split("\n").slice(1);
		return lines.map((line) => line.split(/\s+/)[0]).filter(Boolean);
	} catch (error) {
		logger.error("Failed to list generations", {
			organizationId,
			databaseId,
			error: error instanceof Error ? error.message : String(error),
		});
		return [];
	}
}

export function listSnapshots(
	organizationId: string,
	databaseId: string,
): Array<{ generation: string; index: number; size: number; created: Date }> {
	const replicaUrl = getBackupPath(organizationId, databaseId);

	try {
		const output = execSync(`${LITESTREAM_BINARY} snapshots ${replicaUrl}`, {
			env: {
				...process.env,
				LITESTREAM_ACCESS_KEY_ID: process.env.S3_ACCESS_KEY_ID,
				LITESTREAM_SECRET_ACCESS_KEY: process.env.S3_SECRET_ACCESS_KEY,
			},
			encoding: "utf-8",
		});

		const lines = output.trim().split("\n").slice(1);
		return lines.map((line) => {
			const parts = line.split(/\s+/);
			return {
				generation: parts[1] || "",
				index: parseInt(parts[2] || "0", 10),
				size: parseInt(parts[3] || "0", 10),
				created: new Date(parts[4] || Date.now()),
			};
		});
	} catch (error) {
		logger.error("Failed to list snapshots", {
			organizationId,
			databaseId,
			error: error instanceof Error ? error.message : String(error),
		});
		return [];
	}
}

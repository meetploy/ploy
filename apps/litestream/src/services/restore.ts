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
				replicaUrl,
			});

			await new Promise<void>((resolve, reject) => {
				const proc = spawn(LITESTREAM_BINARY, args, {
					env: {
						...process.env,
						LITESTREAM_ACCESS_KEY_ID: process.env.S3_ACCESS_KEY_ID,
						LITESTREAM_SECRET_ACCESS_KEY: process.env.S3_SECRET_ACCESS_KEY,
						// Required for non-AWS S3 (MinIO, etc)
						AWS_ENDPOINT_URL_S3: process.env.S3_ENDPOINT,
						AWS_REGION: process.env.S3_REGION || "us-east-1",
					},
					stdio: ["ignore", "pipe", "pipe"],
				});

				let stdout = "";
				let stderr = "";

				proc.stdout?.on("data", (data: Buffer) => {
					stdout += data.toString();
				});

				proc.stderr?.on("data", (data: Buffer) => {
					stderr += data.toString();
				});

				proc.on("exit", (code) => {
					if (code === 0) {
						resolve();
					} else {
						const output = stderr || stdout || `Exit code: ${code}`;
						logger.error("Litestream restore command failed", {
							restoreId,
							exitCode: code,
							stdout,
							stderr,
						});
						reject(new Error(`Litestream restore failed: ${output}`));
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

/**
 * List LTX files (backup segments) for a database using litestream v0.5.x ltx command.
 * Returns transaction ranges with their sizes and creation times.
 */
export function listLtxFiles(
	organizationId: string,
	databaseId: string,
): Array<{
	minTxId: number;
	maxTxId: number;
	size: number;
	created: Date;
}> {
	const replicaUrl = getBackupPath(organizationId, databaseId);

	try {
		const output = execSync(`${LITESTREAM_BINARY} ltx ${replicaUrl}`, {
			env: {
				...process.env,
				LITESTREAM_ACCESS_KEY_ID: process.env.S3_ACCESS_KEY_ID,
				LITESTREAM_SECRET_ACCESS_KEY: process.env.S3_SECRET_ACCESS_KEY,
				AWS_ENDPOINT_URL_S3: process.env.S3_ENDPOINT,
				AWS_REGION: process.env.S3_REGION || "us-east-1",
			},
			encoding: "utf-8",
		});

		// Output format: min_txid  max_txid  size  created
		const lines = output.trim().split("\n").slice(1); // Skip header
		return lines
			.map((line) => {
				const parts = line.trim().split(/\s+/);
				if (parts.length < 4) {
					return null;
				}
				return {
					minTxId: parseInt(parts[0] || "0", 10),
					maxTxId: parseInt(parts[1] || "0", 10),
					size: parseInt(parts[2] || "0", 10),
					created: new Date(parts[3] || Date.now()),
				};
			})
			.filter((item): item is NonNullable<typeof item> => item !== null);
	} catch (error) {
		logger.error("Failed to list LTX files", {
			organizationId,
			databaseId,
			error: error instanceof Error ? error.message : String(error),
		});
		return [];
	}
}

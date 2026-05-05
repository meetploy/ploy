import { execSync, spawn } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	renameSync,
	rmSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { stringify } from "yaml";

import {
	createTursoDatabase,
	db,
	deleteTursoDatabase,
	eq,
	getDatabasePlacement,
	getStorageMode,
	getTursoRestoreDatabaseName,
	RestoreStatus,
	StorageMode,
	tables,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";

import { restartBackupProcess, stopBackupProcess } from "./process-manager.js";

const LITESTREAM_BINARY = process.env.LITESTREAM_BINARY ?? "litestream";
const STORAGE_MODE = getStorageMode();
const DB_STORAGE_DIR = process.env.DB_STORAGE_DIR;
if (STORAGE_MODE === StorageMode.BASIC && !DB_STORAGE_DIR) {
	throw new Error("DB_STORAGE_DIR environment variable is required");
}
const BACKUP_BUCKET = process.env.S3_BACKUP_BUCKET ?? "ploy-backups";
const S3_ENDPOINT = process.env.S3_ENDPOINT;
const S3_REGION = process.env.S3_REGION ?? "us-east-1";

export interface RestoreOptions {
	restoreId: string;
	databaseId: string;
	organizationId: string;
	snapshotId?: string;
	targetTimestamp?: Date;
}

function getDatabasePath(databaseId: string): string {
	return join(DB_STORAGE_DIR!, "databases", databaseId, "default.db");
}

async function invalidateDatabaseCache(databaseId: string): Promise<void> {
	const dbServiceUrl = process.env.DB_URL ?? "http://localhost:4004";

	try {
		const invalidateResponse = await fetch(
			`${dbServiceUrl}/invalidate/${databaseId}`,
			{ method: "POST" },
		);

		if (invalidateResponse.ok) {
			logger.info("Invalidated DB service cache", { databaseId });
			return;
		}

		logger.warn("Failed to invalidate DB service cache", {
			databaseId,
			status: invalidateResponse.status,
		});
	} catch (invalidateError) {
		logger.warn("Could not reach DB service to invalidate cache", {
			databaseId,
			error:
				invalidateError instanceof Error
					? invalidateError.message
					: String(invalidateError),
		});
	}
}

async function resolveRestoreTimestamp(options: RestoreOptions): Promise<Date> {
	if (options.targetTimestamp) {
		return options.targetTimestamp;
	}

	if (!options.snapshotId) {
		throw new Error("Restore requires a target timestamp or snapshot");
	}

	const snapshot = await db.query.databaseBackupSnapshot.findFirst({
		where: {
			id: options.snapshotId,
			databaseId: options.databaseId,
		},
	});

	if (!snapshot) {
		throw new Error("Snapshot not found");
	}

	return snapshot.createdAt;
}

async function executeTursoRestore(options: RestoreOptions): Promise<void> {
	const targetTimestamp = await resolveRestoreTimestamp(options);
	const placement = await getDatabasePlacement(options.databaseId);

	if (!placement) {
		throw new Error(`No placement found for database ${options.databaseId}`);
	}

	const databaseRow = await db.query.database.findFirst({
		where: { id: options.databaseId },
		columns: { tursoCloudId: true },
	});

	if (!databaseRow) {
		throw new Error(`Database ${options.databaseId} not found`);
	}

	const sourceDatabaseName = placement.namespace;
	const restoredDatabaseName = getTursoRestoreDatabaseName(
		databaseRow.tursoCloudId,
	);
	let restoredDatabaseCreated = false;
	let placementSwapped = false;

	try {
		await createTursoDatabase({
			name: restoredDatabaseName,
			seed: {
				type: "database",
				name: sourceDatabaseName,
				timestamp: targetTimestamp.toISOString(),
			},
		});
		restoredDatabaseCreated = true;

		await db
			.update(tables.databasePlacement)
			.set({
				namespace: restoredDatabaseName,
				updatedAt: new Date(),
			})
			.where(eq(tables.databasePlacement.databaseId, options.databaseId));
		placementSwapped = true;

		await invalidateDatabaseCache(options.databaseId);

		await db
			.update(tables.databaseRestore)
			.set({
				status: RestoreStatus.COMPLETED,
				completedAt: new Date(),
			})
			.where(eq(tables.databaseRestore.id, options.restoreId));

		if (sourceDatabaseName !== restoredDatabaseName) {
			await deleteTursoDatabase(sourceDatabaseName).catch((error: unknown) => {
				logger.warn("Failed to delete replaced Turso database after restore", {
					databaseId: options.databaseId,
					sourceDatabaseName,
					error: error instanceof Error ? error.message : String(error),
				});
			});
		}
	} catch (error) {
		if (placementSwapped) {
			await db
				.update(tables.databasePlacement)
				.set({
					namespace: sourceDatabaseName,
					updatedAt: new Date(),
				})
				.where(eq(tables.databasePlacement.databaseId, options.databaseId));

			await invalidateDatabaseCache(options.databaseId);
		}

		if (restoredDatabaseCreated) {
			await deleteTursoDatabase(restoredDatabaseName).catch(() => undefined);
		}

		throw error;
	}
}

/**
 * Generate a temporary litestream config file for restore/ltx operations.
 * This is required because litestream CLI doesn't support S3 endpoint via environment variables.
 */
function generateTempConfig(
	organizationId: string,
	databaseId: string,
): { configPath: string; dbPath: string; cleanup: () => void } {
	const tempDir = mkdtempSync(join(tmpdir(), "litestream-"));
	const configPath = join(tempDir, "config.yml");
	const dbPath = join(tempDir, "db.sqlite");

	const config = {
		dbs: [
			{
				path: dbPath,
				replicas: [
					{
						type: "s3",
						bucket: BACKUP_BUCKET,
						path: `backups/${organizationId}/${databaseId}`,
						...(S3_ENDPOINT && { endpoint: S3_ENDPOINT }),
						region: S3_REGION,
						"access-key-id": "$LITESTREAM_ACCESS_KEY_ID",
						"secret-access-key": "$LITESTREAM_SECRET_ACCESS_KEY",
					},
				],
			},
		],
	};

	writeFileSync(configPath, stringify(config));

	return {
		configPath,
		dbPath,
		cleanup: () => {
			try {
				rmSync(tempDir, { recursive: true, force: true });
			} catch {
				// Ignore cleanup errors
			}
		},
	};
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

		if (STORAGE_MODE === StorageMode.TURSO_CLOUD) {
			await executeTursoRestore(options);
			await restartBackupProcess(organizationId);
			return;
		}

		const dbPath = getDatabasePath(databaseId);
		const backupDbPath = `${dbPath}.backup`;
		const restoreTempPath = `${dbPath}.restore`;
		const walPath = `${dbPath}-wal`;
		const shmPath = `${dbPath}-shm`;

		// Backup existing database and WAL files
		if (existsSync(dbPath)) {
			renameSync(dbPath, backupDbPath);
		}
		// Remove WAL/SHM files - they contain changes after restore point
		// and would undo the restore when SQLite opens the database
		if (existsSync(walPath)) {
			unlinkSync(walPath);
		}
		if (existsSync(shmPath)) {
			unlinkSync(shmPath);
		}

		// Generate temp config for S3 endpoint support (required for MinIO)
		const {
			configPath,
			dbPath: configDbPath,
			cleanup,
		} = generateTempConfig(organizationId, databaseId);

		try {
			const args = ["restore", "-config", configPath, "-o", restoreTempPath];

			if (targetTimestamp) {
				args.push("-timestamp", targetTimestamp.toISOString());
			}

			args.push(configDbPath);

			logger.info("Executing litestream restore", {
				restoreId,
				args: args.join(" "),
				configPath,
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

				let stdout = "";
				let stderr = "";

				proc.stdout.on("data", (data: Buffer) => {
					stdout += data.toString();
				});

				proc.stderr.on("data", (data: Buffer) => {
					stderr += data.toString();
				});

				proc.on("exit", (code) => {
					if (code === 0) {
						resolve();
					} else {
						const output = stderr || stdout || `Exit code: ${String(code)}`;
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

			cleanup();

			if (existsSync(restoreTempPath)) {
				renameSync(restoreTempPath, dbPath);
			} else {
				throw new Error("Restore file not created");
			}

			// Enable WAL mode on restored database to create proper WAL files
			// This prevents "ensure wal exists" errors when litestream starts
			try {
				execSync(`sqlite3 "${dbPath}" "PRAGMA journal_mode=WAL;"`, {
					encoding: "utf-8",
				});
				logger.info("Enabled WAL mode on restored database", { dbPath });
			} catch (walError) {
				logger.warn("Failed to enable WAL mode", {
					dbPath,
					error:
						walError instanceof Error ? walError.message : String(walError),
				});
			}

			if (existsSync(backupDbPath)) {
				unlinkSync(backupDbPath);
			}

			await invalidateDatabaseCache(databaseId);

			await db
				.update(tables.databaseRestore)
				.set({
					status: RestoreStatus.COMPLETED,
					completedAt: new Date(),
				})
				.where(eq(tables.databaseRestore.id, restoreId));

			logger.info("Database restore completed", { restoreId, databaseId });
		} catch (restoreError) {
			cleanup();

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
	if (STORAGE_MODE === StorageMode.TURSO_CLOUD) {
		return [];
	}

	const { configPath, dbPath, cleanup } = generateTempConfig(
		organizationId,
		databaseId,
	);

	try {
		const output = execSync(
			`${LITESTREAM_BINARY} ltx -config ${configPath} ${dbPath}`,
			{
				env: {
					...process.env,
					LITESTREAM_ACCESS_KEY_ID: process.env.S3_ACCESS_KEY_ID,
					LITESTREAM_SECRET_ACCESS_KEY: process.env.S3_SECRET_ACCESS_KEY,
				},
				encoding: "utf-8",
			},
		);

		cleanup();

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
		cleanup();
		logger.error("Failed to list LTX files", {
			organizationId,
			databaseId,
			error: error instanceof Error ? error.message : String(error),
		});
		return [];
	}
}

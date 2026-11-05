import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";

import { addLogEntry } from "@/utils/add-log-entry.js";

import { BuildLogLevel, ensureDatabasePlacement } from "@meetploy/db";
import { logger } from "@meetploy/logger";

import { execDatabaseQuery, prepareDatabaseQuery } from "./db-service.js";

export const PLOY_DB_MIGRATIONS_TABLE = "ploy_internal_db_migrations";

interface DatabaseBinding {
	bindingName: string;
	databaseId: string;
}

interface MigrationTarget extends DatabaseBinding {
	migrationsDir: string;
	files: string[];
}

interface AppliedMigrationRow {
	filename: string;
	checksum?: string | null;
}

export interface AppliedMigration {
	bindingName: string;
	databaseId: string;
	filename: string;
	checksum: string;
}

export interface RunProjectDbMigrationsOptions {
	deploymentId: string;
	migrationsDir: string;
	organizationId: string;
	databaseBindings: DatabaseBinding[];
	authBindingNames?: string[];
	dbServiceUrl?: string;
	/** Called after each migration is committed, e.g. to write an audit row. */
	onApplied?: (migration: AppliedMigration) => Promise<void>;
}

export interface RunProjectDbMigrationsResult {
	appliedCount: number;
	skippedCount: number;
	targetCount: number;
}

async function directoryExists(path: string): Promise<boolean> {
	try {
		return (await stat(path)).isDirectory();
	} catch {
		return false;
	}
}

async function getOrderedMigrationFiles(
	path: string,
	reservedDirectoryNames = new Set<string>(),
): Promise<string[]> {
	const entries = await readdir(path, { withFileTypes: true });
	const orderedEntries = entries.sort((a, b) => a.name.localeCompare(b.name));
	const files: string[] = [];

	for (const entry of orderedEntries) {
		if (entry.isFile() && entry.name.endsWith(".sql")) {
			files.push(entry.name);
			continue;
		}

		if (!entry.isDirectory() || reservedDirectoryNames.has(entry.name)) {
			continue;
		}

		const nestedPath = join(path, entry.name);
		const nestedEntries = await readdir(nestedPath, { withFileTypes: true });
		const nestedSqlFiles = nestedEntries
			.filter(
				(nestedEntry) =>
					nestedEntry.isFile() && nestedEntry.name.endsWith(".sql"),
			)
			.map((nestedEntry) => `${entry.name}/${nestedEntry.name}`)
			.sort((a, b) => a.localeCompare(b));

		files.push(...nestedSqlFiles);
	}

	return files;
}

function escapeSqlString(value: string): string {
	return value.replaceAll("'", "''");
}

export function migrationChecksum(content: Buffer | string): string {
	return createHash("sha256").update(content).digest("hex");
}

const LFS_POINTER_PREFIX = "version https://git-lfs.github.com/spec/";

/**
 * sha256 of every `.sql` file under a migrations directory, keyed by its path
 * relative to that directory. Symlinks are ignored, matching the runner.
 */
export async function collectMigrationChecksums(
	migrationsDir: string,
	maxDepth = 3,
): Promise<Record<string, string>> {
	const checksums: Record<string, string> = {};
	async function visit(dir: string, prefix: string, depth: number) {
		const entries = await readdir(dir, { withFileTypes: true });
		for (const entry of entries) {
			const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
			if (entry.isFile() && entry.name.endsWith(".sql")) {
				checksums[relativePath] = migrationChecksum(
					await readFile(join(dir, entry.name)),
				);
			} else if (entry.isDirectory() && depth < maxDepth) {
				await visit(join(dir, entry.name), relativePath, depth + 1);
			}
		}
	}
	if (await directoryExists(migrationsDir)) {
		await visit(migrationsDir, "", 1);
	}
	return checksums;
}

async function resolveMigrationTargets(
	migrationsDir: string,
	databaseBindings: DatabaseBinding[],
	authBindingNames: Set<string>,
): Promise<MigrationTarget[]> {
	if (!(await directoryExists(migrationsDir))) {
		return [];
	}

	const nonAuthBindings = databaseBindings.filter(
		(binding) => !authBindingNames.has(binding.bindingName),
	);
	const reservedBindingDirectoryNames = new Set(
		nonAuthBindings.map((binding) => binding.bindingName),
	);

	const rootSqlFiles = await getOrderedMigrationFiles(
		migrationsDir,
		reservedBindingDirectoryNames,
	);
	const bindingTargets: MigrationTarget[] = [];

	for (const binding of nonAuthBindings) {
		const bindingMigrationsDir = join(migrationsDir, binding.bindingName);
		if (!(await directoryExists(bindingMigrationsDir))) {
			continue;
		}

		const files = await getOrderedMigrationFiles(bindingMigrationsDir);
		if (files.length === 0) {
			continue;
		}

		bindingTargets.push({
			...binding,
			migrationsDir: bindingMigrationsDir,
			files,
		});
	}

	if (rootSqlFiles.length > 0 && bindingTargets.length > 0) {
		throw new Error(
			"Found both root migrations entries and binding-specific migrations directories. Use only one layout.",
		);
	}

	if (rootSqlFiles.length === 0) {
		return bindingTargets;
	}

	if (nonAuthBindings.length === 0) {
		throw new Error(
			"Found migrations entries but no non-auth database bindings are configured for this project.",
		);
	}

	if (nonAuthBindings.length > 1) {
		throw new Error(
			`Found root migrations entries but ${String(nonAuthBindings.length)} database bindings are configured. Move migrations into binding-specific directories under migrations/<bindingName>/.`,
		);
	}

	return [
		{
			...nonAuthBindings[0],
			migrationsDir,
			files: rootSqlFiles,
		},
	];
}

async function ensureMigrationTable(
	databaseId: string,
	organizationId: string,
	dbServiceUrl?: string,
): Promise<void> {
	await execDatabaseQuery(
		{
			databaseId,
			organizationId,
			query: `
CREATE TABLE IF NOT EXISTS ${PLOY_DB_MIGRATIONS_TABLE} (
  filename TEXT PRIMARY KEY,
  executed_at TEXT NOT NULL DEFAULT (datetime('now')),
  checksum TEXT
);
`,
		},
		dbServiceUrl,
	);

	// Tables created before checksums were tracked lack the column.
	const columns = await prepareDatabaseQuery<{ name: string }>(
		{
			databaseId,
			organizationId,
			query: `SELECT name FROM pragma_table_info('${PLOY_DB_MIGRATIONS_TABLE}')`,
		},
		dbServiceUrl,
	);
	if (columns.results.some((column) => column.name === "checksum")) {
		return;
	}
	try {
		await execDatabaseQuery(
			{
				databaseId,
				organizationId,
				query: `ALTER TABLE ${PLOY_DB_MIGRATIONS_TABLE} ADD COLUMN checksum TEXT;`,
			},
			dbServiceUrl,
		);
	} catch (error) {
		// A concurrent run may have added it first.
		if (!String(error).includes("duplicate column")) {
			throw error;
		}
	}
}

async function getAppliedMigrations(
	databaseId: string,
	organizationId: string,
	dbServiceUrl?: string,
): Promise<Map<string, string | null>> {
	const result = await prepareDatabaseQuery<AppliedMigrationRow>(
		{
			databaseId,
			organizationId,
			query: `SELECT filename, checksum FROM ${PLOY_DB_MIGRATIONS_TABLE} ORDER BY filename ASC`,
		},
		dbServiceUrl,
	);

	return new Map(
		result.results.map((row) => [row.filename, row.checksum ?? null]),
	);
}

async function readMigrationFile(
	target: MigrationTarget,
	filename: string,
): Promise<{ sql: string; checksum: string }> {
	const content = await readFile(join(target.migrationsDir, filename));
	const sql = content.toString("utf-8");
	if (sql.startsWith(LFS_POINTER_PREFIX)) {
		throw new Error(
			`DB migration ${target.bindingName}/${filename} is a Git LFS pointer. Commit migrations as regular files.`,
		);
	}
	return { sql, checksum: migrationChecksum(content) };
}

async function runMigrationFile(
	target: MigrationTarget,
	filename: string,
	rawSql: string,
	checksum: string,
	organizationId: string,
	dbServiceUrl: string | undefined,
): Promise<boolean> {
	const sql = rawSql.trim();

	if (sql.length === 0) {
		logger.warn("Skipping empty DB migration file", {
			bindingName: target.bindingName,
			databaseId: target.databaseId,
			filename,
		});
		return false;
	}

	const migrationSql = sql.endsWith(";") ? sql : `${sql};`;
	const escapedFilename = escapeSqlString(filename);

	// Disable foreign keys BEFORE the same-connection transaction and validate
	// them before committing the migration and its bookkeeping together.
	await execDatabaseQuery(
		{
			databaseId: target.databaseId,
			organizationId,
			migration: true,
			query: `${migrationSql}

INSERT INTO ${PLOY_DB_MIGRATIONS_TABLE} (filename, checksum)
VALUES ('${escapedFilename}', '${checksum}');`,
		},
		dbServiceUrl,
	);
	return true;
}

export async function runProjectDbMigrations(
	options: RunProjectDbMigrationsOptions,
): Promise<RunProjectDbMigrationsResult> {
	const authBindingNames = new Set(options.authBindingNames ?? []);
	const targets = await resolveMigrationTargets(
		options.migrationsDir,
		options.databaseBindings,
		authBindingNames,
	);

	if (targets.length === 0) {
		addLogEntry(
			options.deploymentId,
			BuildLogLevel.INFO,
			`No DB migrations found in ${options.migrationsDir}`,
		);

		return {
			appliedCount: 0,
			skippedCount: 0,
			targetCount: 0,
		};
	}

	let appliedCount = 0;
	let skippedCount = 0;

	for (const target of targets) {
		addLogEntry(
			options.deploymentId,
			BuildLogLevel.INFO,
			`Checking DB migrations for ${target.bindingName} (${target.files.length} file${target.files.length === 1 ? "" : "s"})`,
		);

		try {
			await ensureDatabasePlacement({ databaseId: target.databaseId });
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			logger.error("Failed to ensure database placement before migrations", {
				err: error instanceof Error ? error : new Error(message),
				bindingName: target.bindingName,
				databaseId: target.databaseId,
			});
			addLogEntry(
				options.deploymentId,
				BuildLogLevel.ERROR,
				`Failed to ensure database for ${target.bindingName}: ${message}`,
			);
			throw new Error(
				`Failed to ensure database placement for ${target.bindingName} (${target.databaseId}): ${message}`,
			);
		}

		await ensureMigrationTable(
			target.databaseId,
			options.organizationId,
			options.dbServiceUrl,
		);

		const appliedMigrations = await getAppliedMigrations(
			target.databaseId,
			options.organizationId,
			options.dbServiceUrl,
		);

		for (const filename of target.files) {
			const { sql, checksum } = await readMigrationFile(target, filename);
			if (appliedMigrations.has(filename)) {
				const appliedChecksum = appliedMigrations.get(filename);
				if (!appliedChecksum) {
					await execDatabaseQuery(
						{
							databaseId: target.databaseId,
							organizationId: options.organizationId,
							query: `UPDATE ${PLOY_DB_MIGRATIONS_TABLE} SET checksum = '${checksum}' WHERE filename = '${escapeSqlString(filename)}' AND checksum IS NULL;`,
						},
						options.dbServiceUrl,
					);
				} else if (appliedChecksum !== checksum) {
					const message = `DB migration ${target.bindingName}/${filename} was changed after it was applied. Applied migrations are immutable: restore the original file and add a new migration for the change.`;
					addLogEntry(options.deploymentId, BuildLogLevel.ERROR, message);
					throw new Error(message);
				}
				skippedCount += 1;
				addLogEntry(
					options.deploymentId,
					BuildLogLevel.INFO,
					`Skipping DB migration for ${target.bindingName}: ${filename} (already applied)`,
				);
				continue;
			}

			addLogEntry(
				options.deploymentId,
				BuildLogLevel.INFO,
				`Applying DB migration for ${target.bindingName}: ${filename}`,
			);

			let applied: boolean;
			try {
				applied = await runMigrationFile(
					target,
					filename,
					sql,
					checksum,
					options.organizationId,
					options.dbServiceUrl,
				);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				addLogEntry(
					options.deploymentId,
					BuildLogLevel.ERROR,
					`Failed DB migration for ${target.bindingName}: ${filename}\n${message}`,
				);
				throw new Error(
					`DB migration failed for ${target.bindingName}/${filename}: ${message}`,
				);
			}
			if (!applied) {
				continue;
			}
			appliedCount += 1;
			await options.onApplied?.({
				bindingName: target.bindingName,
				databaseId: target.databaseId,
				filename,
				checksum,
			});

			addLogEntry(
				options.deploymentId,
				BuildLogLevel.INFO,
				`Applied DB migration for ${target.bindingName}: ${filename}`,
			);
		}
	}

	addLogEntry(
		options.deploymentId,
		BuildLogLevel.INFO,
		`DB migrations complete: applied ${String(appliedCount)}, skipped ${String(skippedCount)}`,
	);

	return {
		appliedCount,
		skippedCount,
		targetCount: targets.length,
	};
}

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
}

export interface RunProjectDbMigrationsOptions {
	deploymentId: string;
	sourceDir: string;
	organizationId: string;
	databaseBindings: DatabaseBinding[];
	authBindingNames?: string[];
	dbServiceUrl?: string;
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

async function resolveMigrationTargets(
	sourceDir: string,
	databaseBindings: DatabaseBinding[],
	authBindingNames: Set<string>,
): Promise<MigrationTarget[]> {
	const migrationsDir = join(sourceDir, "migrations");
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
  executed_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`,
		},
		dbServiceUrl,
	);
}

async function getAppliedMigrationFilenames(
	databaseId: string,
	organizationId: string,
	dbServiceUrl?: string,
): Promise<Set<string>> {
	const result = await prepareDatabaseQuery<AppliedMigrationRow>(
		{
			databaseId,
			organizationId,
			query: `SELECT filename FROM ${PLOY_DB_MIGRATIONS_TABLE} ORDER BY filename ASC`,
		},
		dbServiceUrl,
	);

	return new Set(result.results.map((row) => row.filename));
}

async function runMigrationFile(
	target: MigrationTarget,
	filename: string,
	organizationId: string,
	dbServiceUrl: string | undefined,
): Promise<void> {
	const migrationPath = join(target.migrationsDir, filename);
	const rawSql = await readFile(migrationPath, "utf-8");
	const sql = rawSql.trim();

	if (sql.length === 0) {
		logger.warn("Skipping empty DB migration file", {
			bindingName: target.bindingName,
			databaseId: target.databaseId,
			migrationPath,
		});
		return;
	}

	const migrationSql = sql.endsWith(";") ? sql : `${sql};`;
	const escapedFilename = escapeSqlString(filename);

	await execDatabaseQuery(
		{
			databaseId: target.databaseId,
			organizationId,
			query: `${migrationSql}

INSERT INTO ${PLOY_DB_MIGRATIONS_TABLE} (filename)
VALUES ('${escapedFilename}');`,
		},
		dbServiceUrl,
	);
}

export async function runProjectDbMigrations(
	options: RunProjectDbMigrationsOptions,
): Promise<RunProjectDbMigrationsResult> {
	const authBindingNames = new Set(options.authBindingNames ?? []);
	const targets = await resolveMigrationTargets(
		options.sourceDir,
		options.databaseBindings,
		authBindingNames,
	);

	if (targets.length === 0) {
		addLogEntry(
			options.deploymentId,
			BuildLogLevel.INFO,
			`No DB migrations found in ${join(options.sourceDir, "migrations")}`,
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

		const appliedFilenames = await getAppliedMigrationFilenames(
			target.databaseId,
			options.organizationId,
			options.dbServiceUrl,
		);

		for (const filename of target.files) {
			if (appliedFilenames.has(filename)) {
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

			try {
				await runMigrationFile(
					target,
					filename,
					options.organizationId,
					options.dbServiceUrl,
				);
				appliedCount += 1;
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

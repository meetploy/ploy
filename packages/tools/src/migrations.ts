import { existsSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

import type { PloyConfig } from "./ploy-config.js";

/**
 * Name of the internal table used to track which migration files have already
 * been applied to a database. Shared by every runtime that applies Ploy DB
 * migrations (local emulator, Vite dev, deploy builder) so a migration applied
 * in one place is not re-applied in another.
 */
export const PLOY_DB_MIGRATIONS_TABLE = "ploy_internal_db_migrations";

export interface MigrationTarget {
	bindingName: string;
	databaseName: string;
	migrationsDir: string;
	files: string[];
}

/**
 * Returns the directory holding a project's DB migrations: the `migrations`
 * field of `ploy.yaml` resolved against the config file's directory, or
 * `migrations/` inside the project directory when unset.
 */
export function getMigrationsDir(
	projectDir: string,
	config: PloyConfig,
	configDir = projectDir,
): string {
	return config.migrations
		? resolve(configDir, config.migrations)
		: join(projectDir, "migrations");
}

/**
 * Resolves the migration targets for a project from its migrations directory
 * (see `getMigrationsDir`) and `ploy.yaml` database bindings. Supports two
 * mutually exclusive layouts:
 *
 * - root layout: `migrations/*.sql` (only valid with a single non-auth db binding)
 * - per-binding layout: `migrations/<bindingName>/*.sql`
 *
 * The auth database binding is excluded — its schema is managed by Ploy.
 */
export function resolveMigrationTargets(
	projectDir: string,
	config: PloyConfig,
	configDir = projectDir,
): MigrationTarget[] {
	const migrationsDir = getMigrationsDir(projectDir, config, configDir);
	if (!directoryExists(migrationsDir)) {
		return [];
	}

	const authBindingName = config.auth?.binding;
	const databaseBindings = Object.entries(config.db ?? {}).filter(
		([bindingName]) => bindingName !== authBindingName,
	);
	const reservedBindingDirectoryNames = new Set(
		databaseBindings.map(([bindingName]) => bindingName),
	);

	const rootSqlFiles = getOrderedMigrationFiles(
		migrationsDir,
		reservedBindingDirectoryNames,
	);
	const bindingTargets: MigrationTarget[] = [];

	for (const [bindingName, databaseName] of databaseBindings) {
		const bindingMigrationsDir = join(migrationsDir, bindingName);
		if (!directoryExists(bindingMigrationsDir)) {
			continue;
		}

		const files = getOrderedMigrationFiles(bindingMigrationsDir);
		if (files.length === 0) {
			continue;
		}

		bindingTargets.push({
			bindingName,
			databaseName,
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

	if (databaseBindings.length === 0) {
		throw new Error(
			"Found migrations entries but no non-auth database bindings are configured for this project.",
		);
	}

	if (databaseBindings.length > 1) {
		throw new Error(
			`Found root migrations entries but ${String(databaseBindings.length)} database bindings are configured. Move migrations into binding-specific directories under migrations/<bindingName>/.`,
		);
	}

	const [bindingName, databaseName] = databaseBindings[0];

	return [
		{
			bindingName,
			databaseName,
			migrationsDir,
			files: rootSqlFiles,
		},
	];
}

function getOrderedMigrationFiles(
	path: string,
	reservedDirectoryNames = new Set<string>(),
): string[] {
	const entries = readdirSync(path, { withFileTypes: true }).sort((a, b) =>
		a.name.localeCompare(b.name),
	);
	const files: string[] = [];

	for (const entry of entries) {
		if (entry.isFile() && entry.name.endsWith(".sql")) {
			files.push(entry.name);
			continue;
		}

		if (!entry.isDirectory() || reservedDirectoryNames.has(entry.name)) {
			continue;
		}

		const nestedPath = join(path, entry.name);
		const nestedSqlFiles = readdirSync(nestedPath, {
			withFileTypes: true,
		})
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

function directoryExists(path: string): boolean {
	if (!existsSync(path)) {
		return false;
	}

	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}

export function escapeSqlString(value: string): string {
	return value.replaceAll("'", "''");
}

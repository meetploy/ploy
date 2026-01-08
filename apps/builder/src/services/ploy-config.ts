import { readFile } from "fs/promises";
import { join } from "path";

import { parse as parseYaml } from "yaml";

import { ProjectKind } from "@meetploy/db";
import { logger } from "@meetploy/logger";

export interface PloyConfig {
	kind?: "nextjs" | "static" | "dynamic" | "worker";
	build?: string;
	out?: string;
	base?: string;
	monorepo?: boolean;
	db?: Record<string, string>; // bindingName -> databaseName (e.g., { DB: "default", USERS_DB: "users" })
}

/**
 * Validates and normalizes a PloyConfig object.
 * Defaults to 'dynamic' kind if not specified.
 * Throws an error for invalid configurations.
 */
function validatePloyConfig(config: PloyConfig): PloyConfig {
	// Default to 'dynamic' if kind is not specified
	if (!config.kind) {
		config.kind = "dynamic";
		logger.info("ploy.yaml: defaulting to 'dynamic' kind");
	}

	// Validate config kind
	if (!["nextjs", "static", "dynamic", "worker"].includes(config.kind)) {
		logger.error("ploy.yaml error: invalid kind", { kind: config.kind });
		throw new Error(
			`ploy.yaml error: invalid kind '${config.kind}', must be 'nextjs', 'static', 'dynamic', or 'worker'`,
		);
	}

	// Validate that build command is provided for static kind
	if (config.kind === "static" && !config.build) {
		logger.error("ploy.yaml error: build command is required for static kind");
		throw new Error(
			"ploy.yaml error: build command is required when kind is 'static'",
		);
	}

	// Validate out path is relative if provided
	if (config.out) {
		// Normalize the path (remove trailing slash)
		config.out = config.out.replace(/\/+$/, "");

		// Check if it's an absolute path
		if (config.out.startsWith("/")) {
			logger.error("ploy.yaml error: out path must be relative", {
				out: config.out,
			});
			throw new Error(
				"ploy.yaml error: out path must be relative, not absolute",
			);
		}

		// Check for path traversal attempts
		if (config.out.includes("..")) {
			logger.error("ploy.yaml error: out path cannot contain '..'", {
				out: config.out,
			});
			throw new Error("ploy.yaml error: out path cannot contain '..'");
		}
	}

	// Validate base path is relative if provided
	if (config.base) {
		// Normalize the path (remove trailing slash)
		config.base = config.base.replace(/\/+$/, "");

		// Check if it's an absolute path
		if (config.base.startsWith("/")) {
			logger.error("ploy.yaml error: base path must be relative", {
				base: config.base,
			});
			throw new Error(
				"ploy.yaml error: base path must be relative, not absolute",
			);
		}

		// Check for path traversal attempts
		if (config.base.includes("..")) {
			logger.error("ploy.yaml error: base path cannot contain '..'", {
				base: config.base,
			});
			throw new Error("ploy.yaml error: base path cannot contain '..'");
		}
	}

	// Validate database bindings if provided
	if (config.db) {
		const bindingNameRegex = /^[A-Z][A-Z0-9_]*$/;
		const databaseNameRegex = /^[a-z][a-z0-9_]*$/;

		for (const [bindingName, databaseName] of Object.entries(config.db)) {
			if (!bindingNameRegex.test(bindingName)) {
				logger.error("ploy.yaml error: invalid binding name", { bindingName });
				throw new Error(
					`ploy.yaml error: invalid binding name '${bindingName}', must be uppercase with underscores (e.g., DB, USERS_DB)`,
				);
			}

			if (!databaseNameRegex.test(databaseName)) {
				logger.error("ploy.yaml error: invalid database name", {
					databaseName,
				});
				throw new Error(
					`ploy.yaml error: invalid database name '${databaseName}', must be lowercase with underscores (e.g., default, users_db)`,
				);
			}
		}

		logger.info("ploy.yaml: validated database bindings", {
			bindings: Object.keys(config.db),
		});
	}

	return config;
}

/**
 * Reads ploy.yaml from a local directory.
 * Use this for e2e tests or when the repository is already cloned.
 */
export async function readPloyConfigFromDirectory(
	projectDir: string,
): Promise<PloyConfig | null> {
	try {
		const ployYamlPath = join(projectDir, "ploy.yaml");
		logger.info("Attempting to read ploy.yaml from directory", {
			path: ployYamlPath,
		});

		const content = await readFile(ployYamlPath, "utf-8");
		const config = parseYaml(content) as PloyConfig;

		logger.info("Successfully read ploy.yaml from directory", { config });

		return validatePloyConfig(config);
	} catch (error) {
		// File doesn't exist, which is fine
		if (error && typeof error === "object" && "code" in error) {
			if (error.code === "ENOENT") {
				logger.info("No ploy.yaml found in directory", { projectDir });
				return null;
			}
		}

		// For other errors, log and rethrow
		logger.warn("Error reading ploy.yaml from directory", { error });
		throw error;
	}
}

export function mapKindToProjectKind(
	kind: "nextjs" | "static" | "dynamic" | "worker",
): ProjectKind {
	return kind === "static" ? ProjectKind.STATIC : ProjectKind.DYNAMIC;
}

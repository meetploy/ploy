import { parse as parseYaml } from "yaml";

import { ProjectKind } from "@ploy/db";
import { logger } from "@ploy/logger";

import type { Octokit } from "@octokit/rest";

export interface PloyConfig {
	kind?: "nextjs" | "static";
	build?: string;
	out?: string;
	base?: string;
	monorepo?: boolean;
	db?: Record<string, string>; // bindingName -> databaseName (e.g., { DB: "default", USERS_DB: "users" })
}

export async function readPloyConfig(
	octokit: Octokit,
	owner: string,
	repo: string,
	commitSha: string,
): Promise<PloyConfig | null> {
	try {
		logger.info("Attempting to read ploy.yaml", { owner, repo, commitSha });

		const { data: fileData } = await octokit.rest.repos.getContent({
			owner,
			repo,
			path: "ploy.yaml",
			ref: commitSha,
		});

		if ("content" in fileData && fileData.content) {
			const content = Buffer.from(fileData.content, "base64").toString("utf-8");
			const config = parseYaml(content) as PloyConfig;

			logger.info("Successfully read ploy.yaml", { config });

			// Validate config
			if (config.kind && !["nextjs", "static"].includes(config.kind)) {
				logger.warn("Invalid kind in ploy.yaml, ignoring", {
					kind: config.kind,
				});
				return null;
			}

			// Validate that build command is provided for static kind
			if (config.kind === "static" && !config.build) {
				logger.warn(
					"ploy.yaml: build command is required when kind is 'static'",
				);
				throw new Error("Build command is required when kind is 'static'");
			}

			// Validate out path is relative if provided
			if (config.out) {
				// Normalize the path (remove trailing slash)
				config.out = config.out.replace(/\/+$/, "");

				// Check if it's an absolute path
				if (config.out.startsWith("/")) {
					logger.warn("ploy.yaml: out path must be relative, not absolute", {
						out: config.out,
					});
					throw new Error("Out path must be relative, not absolute");
				}

				// Check for path traversal attempts
				if (config.out.includes("..")) {
					logger.warn("ploy.yaml: out path cannot contain '..'", {
						out: config.out,
					});
					throw new Error("Out path cannot contain '..'");
				}
			}

			// Validate base path is relative if provided
			if (config.base) {
				// Normalize the path (remove trailing slash)
				config.base = config.base.replace(/\/+$/, "");

				// Check if it's an absolute path
				if (config.base.startsWith("/")) {
					logger.warn("ploy.yaml: base path must be relative, not absolute", {
						base: config.base,
					});
					throw new Error("Base path must be relative, not absolute");
				}

				// Check for path traversal attempts
				if (config.base.includes("..")) {
					logger.warn("ploy.yaml: base path cannot contain '..'", {
						base: config.base,
					});
					throw new Error("Base path cannot contain '..'");
				}
			}

			// Validate database bindings if provided
			if (config.db) {
				const bindingNameRegex = /^[A-Z][A-Z0-9_]*$/;
				const databaseNameRegex = /^[a-z][a-z0-9_]*$/;

				for (const [bindingName, databaseName] of Object.entries(config.db)) {
					if (!bindingNameRegex.test(bindingName)) {
						logger.warn(
							"ploy.yaml: invalid binding name, must be uppercase with underscores",
							{ bindingName },
						);
						throw new Error(
							`Invalid binding name '${bindingName}': must be uppercase with underscores (e.g., DB, USERS_DB)`,
						);
					}

					if (!databaseNameRegex.test(databaseName)) {
						logger.warn(
							"ploy.yaml: invalid database name, must be lowercase with underscores",
							{ databaseName },
						);
						throw new Error(
							`Invalid database name '${databaseName}': must be lowercase with underscores (e.g., default, users_db)`,
						);
					}
				}

				logger.info("ploy.yaml: validated database bindings", {
					bindings: Object.keys(config.db),
				});
			}

			return config;
		}

		return null;
	} catch (error) {
		// 404 means ploy.yaml doesn't exist, which is fine
		if (error && typeof error === "object" && "status" in error) {
			if (error.status === 404) {
				logger.info("No ploy.yaml found in repository", {
					owner,
					repo,
					commitSha,
				});
				return null;
			}
		}

		// For other errors, log and rethrow
		logger.warn("Error reading ploy.yaml", { error });
		throw error;
	}
}

export function mapKindToProjectKind(kind: "nextjs" | "static"): ProjectKind {
	return kind === "nextjs" ? ProjectKind.DYNAMIC : ProjectKind.STATIC;
}

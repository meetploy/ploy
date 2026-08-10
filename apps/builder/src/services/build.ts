import { mkdir, readdir, rm } from "fs/promises";
import { join, relative } from "path";

import { addLogEntry } from "@/utils/add-log-entry.js";
import { execStream } from "@/utils/exec-stream.js";
import { detectPackageManager } from "@/utils/lockfile-detector.js";
import { logBuildToolVersions } from "@/utils/log-build-tool-versions.js";
import { setDefaultToolVersion } from "@/utils/set-default-tool-version.js";

import { db, BuildLogLevel, eq, getGitHubToken, tables } from "@meetploy/db";
import { logger } from "@meetploy/logger";
import { GITHUB_AUTH_ERROR_MESSAGE } from "@meetploy/shared";
import { detectMonorepo, resolveEnvVars } from "@meetploy/tools";

import { buildNextJsProject, setupNextJsProject } from "./build-nextjs.js";
import { buildNuxtProject, setupNuxtProject } from "./build-nuxt.js";
import { buildStaticProject } from "./build-static.js";
import { buildViteCloudflareProject } from "./build-vite-cloudflare.js";
import { buildSimpleWorker, setupSimpleWorkerProject } from "./build-worker.js";
import { cloneOrUpdateRepository } from "./git-operations.js";
import {
	normalizePloyConfig,
	readPloyConfigFromDirectory,
} from "./ploy-config.js";
import {
	detectNextJsProject,
	detectNuxtProject,
	detectViteCloudflareProject,
	resolveSimpleWorkerEntrypoint,
} from "./project-detector.js";

import type { PloyConfig } from "./ploy-config.js";
import type { PackageManagerConfig } from "@/utils/lockfile-detector.js";

/**
 * Extracts a meaningful error message from command output.
 * Package managers like pnpm often output error messages to stdout, not stderr,
 * while stderr may contain unrelated warnings (like Node.js deprecation warnings).
 * This function looks for error patterns and extracts the last meaningful lines.
 */
function extractErrorMessage(stdout: string, stderr: string): string {
	// Patterns that indicate actual error lines (case-insensitive)
	const errorPatterns = [
		/ERR_PNPM/i,
		/ELIFECYCLE/i,
		/Command failed/i,
		/Error:/i,
		/npm ERR!/i,
		/error\[/i, // e.g., error[E0432]
		/failed with exit code/i,
		/cannot find module/i,
		/not found/i,
	];

	// Combine stdout and stderr for analysis
	const combined = `${stdout}\n${stderr}`;
	const lines = combined.split("\n").filter((line) => line.trim());

	// Find lines that match error patterns
	const errorLines: string[] = [];
	for (const line of lines) {
		for (const pattern of errorPatterns) {
			if (pattern.test(line)) {
				errorLines.push(line.trim());
				break;
			}
		}
	}

	// If we found error lines, return the last few (most relevant)
	if (errorLines.length > 0) {
		// Return the last 3 error lines, or all if fewer
		const relevantErrors = errorLines.slice(-3);
		return relevantErrors.join("\n");
	}

	// Fall back to the last few non-empty lines if no patterns matched
	const lastLines = lines.slice(-5).filter((line) => {
		// Filter out noise like deprecation warnings
		return !line.includes("DeprecationWarning") && !line.includes("--trace-");
	});

	if (lastLines.length > 0) {
		return lastLines.join("\n");
	}

	// Last resort: return stderr or a generic message
	return stderr.trim() || "Unknown error";
}

// Re-export for backward compatibility
export { modifyNextConfigForStandalone } from "./project-detector.js";

export interface BuildResult {
	outputDir: string;
	success: boolean;
	error?: string;
	ployConfig?: PloyConfig | null;
	sourceDir?: string;
	/** Whether the project has Ploy handlers (queue/workflow) bundled as handlers.js */
	hasHandlers?: boolean;
	assetsDir?: string;
	assetConfig?: {
		binding?: string;
		notFoundHandling?: "none" | "404-page" | "single-page-application";
		runWorkerFirst?: boolean | string[];
	};
}

export interface BuildFromDirectoryOptions {
	/** The directory containing the project to build */
	projectDir: string;
	/** Whether this is a dynamic (worker) or static build */
	projectKind: "static" | "dynamic";
	/** Custom build command to run instead of the default */
	customBuildCommand?: string;
	/** Custom output directory for static builds (default: "out") */
	customOutDir?: string;
	/** Environment variables to pass to the build */
	environmentVariables?: Record<string, string>;
	/** Optional deployment ID for logging */
	deploymentId?: string;
	/** The directory to install dependencies in (for monorepos) */
	installDir?: string;
	/** The directory to run the build command in (for monorepos with buildCommandInInstallBase) */
	buildCommandDir?: string;
	/** Optional ploy config for build settings like compatibility flags */
	ployConfig?: PloyConfig | null;
}

/**
 * Builds a project from a directory on disk.
 * This is the pure build function without any GitHub/deployment dependencies.
 * Use this for e2e tests or when you already have the source code on disk.
 */
export async function buildFromDirectory(
	options: BuildFromDirectoryOptions,
): Promise<BuildResult> {
	const {
		projectDir,
		projectKind,
		customBuildCommand,
		customOutDir,
		environmentVariables,
		deploymentId,
		installDir: customInstallDir,
		buildCommandDir: customBuildCommandDir,
		ployConfig: providedPloyConfig,
	} = options;

	const isDynamic = projectKind === "dynamic";

	// Default install and build directories to projectDir
	const installDir = customInstallDir ?? projectDir;
	const workingDir = projectDir;
	const buildCommandDir = customBuildCommandDir ?? workingDir;

	try {
		let ployConfig = normalizePloyConfig(providedPloyConfig);

		if (!ployConfig) {
			ployConfig = normalizePloyConfig(
				await readPloyConfigFromDirectory(projectDir),
			);

			if (buildCommandDir !== projectDir) {
				const buildCommandDirConfig = normalizePloyConfig(
					await readPloyConfigFromDirectory(buildCommandDir),
				);
				if (buildCommandDirConfig) {
					ployConfig = buildCommandDirConfig;
				}
			}
		}

		logger.info(`Starting ${isDynamic ? "dynamic" : "static"} build`, {
			projectDir,
			projectKind,
			workingDir,
			installDir,
		});

		// Ensure .tool-versions exists with pnpm version
		await setDefaultToolVersion(installDir);

		// Log build tool versions at the start of each build. Resolve them in
		// installDir so asdf-shimmed tools report the versions pinned by the
		// project's .tool-versions (the ones the install/build actually use).
		await logBuildToolVersions(deploymentId, installDir);

		// Detect package manager and get install command
		const packageManager = await detectPackageManager(installDir);

		if (deploymentId) {
			await addLogEntry(
				deploymentId,
				BuildLogLevel.INFO,
				`Installing dependencies with ${String(packageManager.name)}...`,
			);
		}

		logger.info("Installing dependencies", {
			packageManager: packageManager.name,
			installDir,
		});

		const installStartTime = Date.now();
		const installResult = await execStream(packageManager.installCommand, {
			cwd: installDir,
			deploymentId,
			command: packageManager.installCommand,
			// Use NODE_ENV=development to ensure devDependencies are installed
			// (needed for build tools like TypeScript, bundlers, etc.)
			env: { NODE_ENV: "development" },
		});

		if (installResult.exitCode !== 0) {
			const errorMessage = extractErrorMessage(
				installResult.stdout,
				installResult.stderr,
			);
			throw new Error(`Failed to install dependencies: ${errorMessage}`);
		}

		const installDuration = Date.now() - installStartTime;
		if (deploymentId) {
			await addLogEntry(
				deploymentId,
				BuildLogLevel.INFO,
				`Dependencies installed in ${String(installDuration)}ms`,
				packageManager.installCommand,
			);
		}

		// Run the actual build
		const buildResult = await runBuild({
			workingDir,
			buildCommandDir,
			projectDir,
			isDynamic,
			packageManager,
			customBuildCommand,
			customOutDir,
			environmentVariables,
			deploymentId,
			ployConfig,
		});

		return buildResult;
	} catch (error) {
		logger.error(
			"Build failed",
			error instanceof Error ? error : new Error(String(error)),
		);

		return {
			outputDir: "",
			success: false,
			error: error instanceof Error ? error.message : String(error),
		};
	}
}

interface RunBuildOptions {
	workingDir: string;
	buildCommandDir: string;
	projectDir: string;
	isDynamic: boolean;
	packageManager: PackageManagerConfig;
	customBuildCommand?: string;
	customOutDir?: string;
	environmentVariables?: Record<string, string>;
	deploymentId?: string;
	ployConfig?: PloyConfig | null;
}

/**
 * Runs the build process for a project.
 * This is the core build logic extracted from buildProject.
 */
async function runBuild(options: RunBuildOptions): Promise<BuildResult> {
	const {
		workingDir,
		buildCommandDir,
		projectDir,
		isDynamic,
		packageManager,
		customBuildCommand,
		customOutDir,
		environmentVariables,
		deploymentId,
		ployConfig,
	} = options;

	// Track which project type we detected for the build phase
	let isNextJsProject = false;
	let isNuxtProject = false;
	let isSimpleWorker = false;
	let isViteCloudflareProject = false;
	let simpleWorkerEntrypoint: string | null = null;
	let nextConfigFile: string | null = null;
	let nuxtConfigFile: string | null = null;
	let viteConfigFile: string | null = null;

	if (isDynamic) {
		nextConfigFile = await detectNextJsProject(workingDir);

		if (nextConfigFile) {
			isNextJsProject = true;
			await setupNextJsProject({
				workingDir,
				buildCommandDir,
				projectDir,
				packageManager,
				customBuildCommand,
				environmentVariables,
				deploymentId,
				ployConfig,
			});
		} else {
			// Not a Next.js project, check for Nuxt
			nuxtConfigFile = await detectNuxtProject(workingDir);

			if (nuxtConfigFile) {
				isNuxtProject = true;
				await setupNuxtProject(
					{
						workingDir,
						buildCommandDir,
						projectDir,
						packageManager,
						customBuildCommand,
						environmentVariables,
						deploymentId,
						ployConfig,
					},
					nuxtConfigFile,
				);
			} else {
				// Not a Nuxt project, check for Cloudflare Vite
				viteConfigFile = await detectViteCloudflareProject(workingDir);

				if (viteConfigFile) {
					isViteCloudflareProject = true;
				} else {
					// Not a Cloudflare Vite project, check for simple worker.
					// An explicit `main:` in ploy.yaml wins over convention-based
					// detection (index.ts / src/index.ts).
					simpleWorkerEntrypoint = await resolveSimpleWorkerEntrypoint(
						workingDir,
						ployConfig,
					);

					if (simpleWorkerEntrypoint) {
						isSimpleWorker = true;
						await setupSimpleWorkerProject(
							{
								workingDir,
								buildCommandDir,
								projectDir,
								packageManager,
								customBuildCommand,
								environmentVariables,
								deploymentId,
								ployConfig,
							},
							simpleWorkerEntrypoint,
						);
					} else {
						throw new Error(
							"Repository is not a Next.js, Nuxt, Cloudflare Vite, or simple worker project (no next.config.*, nuxt.config.*, Cloudflare Vite plugin, index.ts, src/index.ts, or ploy.yaml 'main' entry found)",
						);
					}
				}
			}
		}
	}

	let outputDir: string;
	let hasHandlers = false;
	let assetsDir: string | undefined;
	let assetConfig:
		| {
				binding?: string;
				notFoundHandling?: "none" | "404-page" | "single-page-application";
				runWorkerFirst?: boolean | string[];
		  }
		| undefined;

	if (isDynamic && isNextJsProject && nextConfigFile) {
		const nextJsResult = await buildNextJsProject(
			{
				workingDir,
				buildCommandDir,
				projectDir,
				packageManager,
				customBuildCommand,
				environmentVariables,
				deploymentId,
				ployConfig,
			},
			nextConfigFile,
		);
		outputDir = nextJsResult.outputDir;
		hasHandlers = nextJsResult.hasHandlers;
	} else if (isDynamic && isNuxtProject) {
		outputDir = await buildNuxtProject({
			workingDir,
			buildCommandDir,
			projectDir,
			packageManager,
			customBuildCommand,
			environmentVariables,
			deploymentId,
			ployConfig,
		});
	} else if (isDynamic && isViteCloudflareProject) {
		const viteCloudflareResult = await buildViteCloudflareProject({
			workingDir,
			buildCommandDir,
			packageManager,
			ployConfig,
			customBuildCommand,
			customOutDir,
			environmentVariables,
			deploymentId,
		});
		outputDir = viteCloudflareResult.outputDir;
		assetsDir = viteCloudflareResult.assetsDir;
		assetConfig = viteCloudflareResult.assetConfig;
	} else if (isDynamic && isSimpleWorker && simpleWorkerEntrypoint) {
		const simpleWorkerResult = await buildSimpleWorker(
			{
				workingDir,
				buildCommandDir,
				projectDir,
				packageManager,
				customBuildCommand,
				environmentVariables,
				deploymentId,
				ployConfig,
			},
			simpleWorkerEntrypoint,
		);
		outputDir = simpleWorkerResult.outputDir;
		assetsDir = simpleWorkerResult.assetsDir;
		assetConfig = simpleWorkerResult.assetConfig;
	} else {
		outputDir = await buildStaticProject({
			workingDir,
			packageManager,
			customBuildCommand,
			customOutDir,
			environmentVariables,
			deploymentId,
		});
	}

	const workingDirContents = await readdir(workingDir);
	logger.info("Working directory contents after build", {
		workingDir,
		contents: workingDirContents,
		count: workingDirContents.length,
	});

	if (deploymentId) {
		await addLogEntry(
			deploymentId,
			BuildLogLevel.INFO,
			`Working directory contains ${String(workingDirContents.length)} items: ${workingDirContents.join(", ")}`,
		);
	}

	logger.info(
		`${isDynamic ? "Dynamic" : "Static"} build completed successfully`,
		{
			outputDir,
			hasHandlers,
		},
	);

	return {
		outputDir,
		success: true,
		sourceDir: workingDir,
		hasHandlers,
		assetsDir,
		assetConfig,
	};
}

/**
 * Builds a project from a GitHub repository.
 * This is the main entry point for deployments that clones the repo and then builds it.
 */
export async function buildProject(
	repositoryId: string,
	deploymentId?: string,
	commitSha?: string,
	environmentVariables?: Record<string, string>,
	projectKind?: "static" | "dynamic",
	customBuildCommand?: string,
	customOutDir?: string,
	basePath?: string,
	isMonorepo?: boolean,
	baseDirectory?: string,
	installBase?: string,
	buildCommandInInstallBase?: boolean,
	projectId?: string,
): Promise<BuildResult> {
	const buildDir = process.env.BUILD_DIR ?? "/tmp/build";
	const isDynamic = projectKind === "dynamic";

	// Get projectId from deployment if not provided
	let effectiveProjectId = projectId;
	if (!effectiveProjectId && deploymentId) {
		const deployment = await db.query.deployment.findFirst({
			where: {
				id: { eq: deploymentId },
			},
		});
		if (deployment) {
			effectiveProjectId = deployment.projectId;
		}
	}

	// Use projectId for directory if available, otherwise fall back to repositoryId with timestamp
	const dirName = effectiveProjectId
		? `ploy-${isDynamic ? "dynamic" : "static"}-${effectiveProjectId}`
		: `ploy-${isDynamic ? "dynamic" : "static"}-${repositoryId}-${String(Date.now())}`;

	const tempDir = join(buildDir, dirName);
	const projectDir = join(tempDir, "project");

	// Use baseDirectory for the build working directory, fallback to basePath for backward compatibility
	const effectiveBaseDir = baseDirectory ?? basePath;
	const workingDir = effectiveBaseDir
		? join(projectDir, effectiveBaseDir)
		: projectDir;

	// Use installBase for the install directory, fallback to monorepo logic
	const installDir = installBase
		? join(projectDir, installBase)
		: isMonorepo
			? projectDir
			: workingDir;

	// Determine the directory for running the build command
	// If buildCommandInInstallBase is true and there's a custom build command, use installDir
	// Otherwise use workingDir (default behavior)
	const buildCommandDir =
		buildCommandInInstallBase && customBuildCommand ? installDir : workingDir;

	try {
		logger.info(`Starting ${isDynamic ? "dynamic" : "static"} build`, {
			repositoryId,
			tempDir,
			commitSha,
			projectKind,
			basePath,
			workingDir,
			installDir,
			isMonorepo,
		});

		logger.info("Creating temp directory", { tempDir });
		await mkdir(tempDir, { recursive: true });
		logger.info("Temp directory created", { tempDir });

		logger.info("Fetching repository from database", { repositoryId });
		const [repository] = await db
			.select()
			.from(tables.repository)
			.where(eq(tables.repository.id, repositoryId))
			.limit(1);
		logger.info("Repository fetched", { repositoryId, found: !!repository });

		if (!repository) {
			throw new Error(`Repository not found: ${repositoryId}`);
		}

		logger.info("Getting GitHub token for user", { userId: repository.userId });
		const token = await getGitHubToken(repository.userId);
		logger.info("GitHub token retrieved", {
			userId: repository.userId,
			hasToken: !!token,
		});
		if (!token) {
			throw new Error(GITHUB_AUTH_ERROR_MESSAGE);
		}

		// Get the deployment to get the branch and commitSha if not provided
		let branch = repository.defaultBranch;
		let finalCommitSha = commitSha;

		if (deploymentId && !commitSha) {
			const deployment = await db.query.deployment.findFirst({
				where: {
					id: { eq: deploymentId },
				},
			});

			if (deployment) {
				branch = deployment.branch;
				finalCommitSha = deployment.commitSha;
			}
		}

		if (!finalCommitSha) {
			throw new Error("Commit SHA is required for deployment");
		}

		await cloneOrUpdateRepository(
			repository.cloneUrl,
			token,
			projectDir,
			branch,
			finalCommitSha,
			deploymentId,
		);

		// Read ploy.yaml from the cloned repository root
		let ployConfig = normalizePloyConfig(
			await readPloyConfigFromDirectory(projectDir),
		);
		let ployConfigDir = projectDir;

		// If there's a working directory different from the project root,
		// try reading ploy.yaml from there — it takes precedence over root
		if (workingDir !== projectDir) {
			const workingDirConfig = normalizePloyConfig(
				await readPloyConfigFromDirectory(workingDir),
			);
			if (workingDirConfig) {
				logger.info(
					"Using ploy.yaml from working directory (takes precedence over root)",
					{ workingDir },
				);
				ployConfig = workingDirConfig;
				ployConfigDir = workingDir;
			}
		}

		// Log ploy.yaml details to build logs
		if (deploymentId) {
			const relConfigDir = relative(projectDir, ployConfigDir) || ".";
			const relConfigPath = join(relConfigDir, "ploy.yaml");

			if (ployConfig) {
				// Redact env values from the config before logging
				const safeConfig = { ...ployConfig };
				if (safeConfig.env) {
					safeConfig.env = Object.fromEntries(
						Object.keys(safeConfig.env).map((k) => [k, "***"]),
					);
				}

				await addLogEntry(
					deploymentId,
					BuildLogLevel.INFO,
					`Read ploy.yaml from ${relConfigPath} (directory: ${relConfigDir})\n${JSON.stringify(safeConfig)}`,
				);
			} else {
				const relWorkingDir = relative(projectDir, workingDir) || ".";
				const searchedPaths =
					workingDir !== projectDir
						? `./ploy.yaml and ${join(relWorkingDir, "ploy.yaml")}`
						: "./ploy.yaml";
				await addLogEntry(
					deploymentId,
					BuildLogLevel.INFO,
					`No ploy.yaml found (searched: ${searchedPaths})`,
				);
			}

			// Log environment variable names (never values)
			const ployEnvNames = ployConfig?.env ? Object.keys(ployConfig.env) : [];
			const settingsEnvNames = environmentVariables
				? Object.keys(environmentVariables)
				: [];
			const overriddenBySettings = ployEnvNames.filter((name) =>
				settingsEnvNames.includes(name),
			);

			const envLines: string[] = [];
			if (settingsEnvNames.length > 0) {
				envLines.push(
					`Environment variables from project settings: ${settingsEnvNames.join(", ")}`,
				);
			}
			if (ployEnvNames.length > 0) {
				envLines.push(
					`Environment variables from ploy.yaml: ${ployEnvNames.join(", ")}`,
				);
			}
			if (overriddenBySettings.length > 0) {
				envLines.push(
					`Overridden by project settings: ${overriddenBySettings.join(", ")}`,
				);
			}

			if (envLines.length > 0) {
				await addLogEntry(
					deploymentId,
					BuildLogLevel.INFO,
					envLines.join("\n"),
				);
			}
		}

		// Merge ploy.yaml env vars into the build environment.
		// Resolve $VAR references in ploy.yaml against project settings env vars,
		// then merge with project settings (project settings take precedence).
		let mergedEnvironmentVariables = environmentVariables;
		if (ployConfig?.env) {
			const resolvedPloyEnv = resolveEnvVars(
				ployConfig.env,
				environmentVariables ?? {},
				environmentVariables ?? {},
			);
			mergedEnvironmentVariables = {
				...resolvedPloyEnv,
				...(environmentVariables ?? {}),
			};
			logger.info("Merged ploy.yaml env vars into build environment", {
				resolvedKeys: Object.keys(resolvedPloyEnv),
			});
		}

		// Skew protection is on by default; opt out via `skew_protection: false`.
		// `NEXT_DEPLOYMENT_ID` is read natively by `next build`, so Next.js pins
		// its framework-managed requests to this deployment automatically — no
		// user config required. `PLOY_SKEW_PROTECTION` / `PLOY_DEPLOYMENT_ID` let
		// other frameworks opt in manually.
		if (ployConfig?.skew_protection !== false) {
			mergedEnvironmentVariables = {
				...(mergedEnvironmentVariables ?? {}),
				PLOY_SKEW_PROTECTION: "1",
				...(deploymentId
					? {
							NEXT_DEPLOYMENT_ID: deploymentId,
							PLOY_DEPLOYMENT_ID: deploymentId,
						}
					: {}),
			};
		}

		// Detect if this is a monorepo before trying to detect project type
		const monorepoInfo = await detectMonorepo(projectDir);

		if (monorepoInfo.isMonorepo) {
			logger.info("Detected monorepo", {
				type: monorepoInfo.type,
				indicators: monorepoInfo.indicators,
			});

			// Check if a base directory is configured (from project settings or ploy.yaml)
			const hasBaseConfigured = baseDirectory ?? basePath ?? ployConfig?.base;

			if (!hasBaseConfigured) {
				const indicatorsList = monorepoInfo.indicators.join(", ");
				const warningMessage = `Monorepo detected (found: ${indicatorsList}). If your build fails, you may need to configure which project to build by either:
1. Setting the base directory in project settings, or
2. Adding a 'base' field in ploy.yaml (e.g., base: apps/my-app)

For more information, see: https://docs.meetploy.com/configuration#monorepo`;

				logger.warn("Monorepo detected but no base directory configured", {
					type: monorepoInfo.type,
					indicators: monorepoInfo.indicators,
				});

				if (deploymentId) {
					await addLogEntry(
						deploymentId,
						BuildLogLevel.WARNING,
						warningMessage,
					);
				}
			}
		}

		// Apply ploy.yaml settings (override passed parameters)
		let effectiveProjectKind = projectKind ?? "static";
		let effectiveBuildCommand = customBuildCommand;
		let effectiveOutDir = customOutDir;
		let effectiveWorkingDir = workingDir;
		let effectiveInstallDir = installDir;
		let effectiveBuildCommandDir = buildCommandDir;

		if (ployConfig) {
			// Apply kind from ploy.yaml
			if (ployConfig.kind) {
				effectiveProjectKind =
					ployConfig.kind === "static" ? "static" : "dynamic";
				logger.info("Using project kind from ploy.yaml", {
					kind: effectiveProjectKind,
				});
			}

			// Apply build command from ploy.yaml
			if (ployConfig.build) {
				effectiveBuildCommand = ployConfig.build;
				logger.info("Using build command from ploy.yaml", {
					build: effectiveBuildCommand,
				});
			}

			// Apply output directory from ploy.yaml
			if (ployConfig.out) {
				effectiveOutDir = ployConfig.out;
				logger.info("Using output directory from ploy.yaml", {
					out: effectiveOutDir,
				});
			}

			// Apply base directory from ploy.yaml (affects working directory)
			if (ployConfig.base) {
				effectiveWorkingDir = join(projectDir, ployConfig.base);
				// Install at the repo root when this is a monorepo, either from
				// the caller (e.g., a project with ployConfigPath set) or from
				// workspace indicator files in the cloned tree. Otherwise install
				// inside the project's base.
				const monorepoForInstall =
					(isMonorepo ?? false) || monorepoInfo.isMonorepo;
				effectiveInstallDir = monorepoForInstall
					? projectDir
					: effectiveWorkingDir;
				effectiveBuildCommandDir =
					buildCommandInInstallBase && effectiveBuildCommand
						? effectiveInstallDir
						: effectiveWorkingDir;
				logger.info("Using base directory from ploy.yaml", {
					base: ployConfig.base,
					workingDir: effectiveWorkingDir,
					monorepo: monorepoForInstall,
				});
			}
		}

		// Delegate to buildFromDirectory for the actual build
		const result = await buildFromDirectory({
			projectDir: effectiveWorkingDir,
			projectKind: effectiveProjectKind,
			customBuildCommand: effectiveBuildCommand,
			customOutDir: effectiveOutDir,
			environmentVariables: mergedEnvironmentVariables,
			deploymentId,
			installDir: effectiveInstallDir,
			buildCommandDir: effectiveBuildCommandDir,
			ployConfig,
		});

		if (!result.success) {
			throw new Error(result.error ?? "Build failed");
		}

		logger.info(
			`${isDynamic ? "Dynamic" : "Static"} build completed successfully`,
			{
				repositoryId,
				outputDir: result.outputDir,
			},
		);

		return {
			...result,
			ployConfig,
			sourceDir: effectiveWorkingDir,
		};
	} catch (error) {
		logger.error(
			"Build failed",
			error instanceof Error ? error : new Error(String(error)),
		);

		// Only cleanup if we don't have a projectId (temporary build)
		// For projectId-based builds, preserve the directory for reuse
		if (!effectiveProjectId) {
			try {
				await rm(tempDir, { recursive: true, force: true });
			} catch (cleanupError) {
				logger.error(
					"Failed to cleanup temp directory",
					cleanupError instanceof Error
						? cleanupError
						: new Error(String(cleanupError)),
				);
			}
		} else {
			logger.info("Preserving build directory for reuse", { tempDir });
		}

		return {
			outputDir: "",
			success: false,
			error: error instanceof Error ? error.message : String(error),
		};
	}
}

export async function cleanupDynamicBuildDirectory(
	outputDir: string,
): Promise<void> {
	try {
		const tempDir = outputDir
			.replace("/dist", "")
			.replace("/.open-next", "")
			.replace("/out", "")
			.replace("/project", "");

		// Check if this is a projectId-based directory (doesn't have timestamp)
		// Format: ploy-{dynamic|static}-{projectId} vs ploy-{dynamic|static}-{repositoryId}-{timestamp}
		const dirName = tempDir.split("/").pop() ?? "";
		const parts = dirName.split("-");

		// If directory name has exactly 3 parts (ploy-{type}-{id}), it's projectId-based
		// If it has 4+ parts (ploy-{type}-{id}-{timestamp}), it's temporary
		const isProjectIdBased = parts.length === 3;

		if (isProjectIdBased) {
			logger.info("Preserving projectId-based build directory", { tempDir });
			// For projectId-based builds, only clean build artifacts, not the entire directory
			// This preserves the git repository for faster subsequent builds
			return;
		}

		// For temporary builds, delete the entire directory
		await rm(tempDir, { recursive: true, force: true });
		logger.info("Cleaned up temporary build directory", { tempDir });
	} catch (error) {
		logger.error(
			"Failed to cleanup build directory",
			error instanceof Error ? error : new Error(String(error)),
		);
	}
}

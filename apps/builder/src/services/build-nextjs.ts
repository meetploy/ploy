import {
	access,
	copyFile,
	mkdir,
	readdir,
	readFile,
	realpath,
	rename,
	writeFile,
	cp,
} from "fs/promises";
import { createRequire } from "module";
import { dirname, join, resolve, sep } from "path";

import { addLogEntry } from "@/utils/add-log-entry.js";
import { execStream } from "@/utils/exec-stream.js";

import { logger } from "@meetploy/logger";
import {
	NEXTJS_ISR_OVERRIDES_CODE,
	NEXTJS_ISR_OVERRIDES_FILE,
	NEXTJS_ISR_OVERRIDES_TYPES,
	NEXTJS_ISR_OVERRIDES_TYPES_FILE,
} from "@meetploy/shared";
import { BuildLogLevel } from "@meetploy/shared/build-enums";
import {
	describeAiSdkProviderResult,
	ensureAiSdkProvider,
	getAddDevDependencyCommand,
	getRunCommand,
	isPnpmWorkspace,
	type PackageManagerName,
} from "@meetploy/tools/build";

import { compactWorkerFile } from "./compact-worker.js";
import { writeFrameworkAssetManifest } from "./framework-assets.js";
import { resolveOpenNextCli } from "./next-prerender-layout.js";
import { populateImmutableImageCache } from "./next-prerender.js";
import {
	getCompatibilityFlags,
	getCompatibilityDate,
	DEFAULT_COMPATIBILITY_FLAGS,
	DEFAULT_COMPATIBILITY_DATE,
	type PloyConfig,
} from "./ploy-config.js";
import { modifyNextConfigForStandalone } from "./project-detector.js";

import type { FrameworkAssetConfig } from "./framework-assets.js";
import type { PackageManagerConfig } from "@/utils/lockfile-detector.js";

/**
 * OpenNext adapter installed for Next.js apps that don't bring their own.
 * Must support Node.js middleware (Next.js 16 `proxy.ts`, since 1.20.3) and
 * current Next.js releases. `examples/nextjs-proxy` pins the same versions so
 * its e2e test exercises them.
 */
export const OPENNEXT_CLOUDFLARE_VERSION = "1.20.10";
/** Wrangler installed alongside OpenNext; satisfies its peer range. */
export const NEXTJS_WRANGLER_VERSION = "4.149.0";

const OPENNEXT_LOAD_MANIFEST_PLUGIN = join(
	"dist",
	"cli",
	"build",
	"patches",
	"plugins",
	"load-manifest.js",
);
const SERVER_MANIFEST_GLOB =
	"{*-manifest,required-server-files,prefetch-hints}.json";
const SERVER_MANIFEST_GLOB_WITH_PREVIEW_PROPS =
	"{*-manifest,required-server-files,prefetch-hints,preview-props}.json";

/**
 * Next.js 16.4 moved the draft-mode keys out of `prerender-manifest.json` into
 * `.next/server/preview-props.json`, which `NextNodeServer` loads on every
 * request. OpenNext (through at least 1.20.10) inlines only manifests matching
 * `*-manifest.json` and a few named files into the worker, so every request
 * failed with "Unexpected loadManifest(/.next/server/preview-props.json)
 * call!". Apply the upstream fix (opennextjs/opennextjs-cloudflare#1356) to the
 * installed adapter until a release includes it; adapters that already match
 * the file, or whose patch no longer has this shape, are left alone.
 *
 * Returns the adapter files that were patched.
 */
export async function patchOpenNextPreviewProps(
	dirs: string[],
): Promise<string[]> {
	const patched: string[] = [];
	const seen = new Set<string>();
	for (const dir of dirs) {
		let file: string;
		try {
			file = await realpath(
				join(
					dir,
					"node_modules",
					"@opennextjs",
					"cloudflare",
					OPENNEXT_LOAD_MANIFEST_PLUGIN,
				),
			);
		} catch {
			continue;
		}
		if (seen.has(file)) {
			continue;
		}
		seen.add(file);
		const contents = await readFile(file, "utf-8");
		if (!contents.includes(SERVER_MANIFEST_GLOB)) {
			continue;
		}
		// Swap in a new file instead of writing in place: package managers
		// hard-link node_modules files to their shared content store.
		const staged = `${file}.ploy-${String(process.pid)}`;
		await writeFile(
			staged,
			contents.replaceAll(
				SERVER_MANIFEST_GLOB,
				SERVER_MANIFEST_GLOB_WITH_PREVIEW_PROPS,
			),
			"utf-8",
		);
		await rename(staged, file);
		patched.push(file);
	}
	return patched;
}

const CONFIG_HEADERS_RETURN = "return routesManifest.headers;";
const CONFIG_HEADERS_WITH_ON_MATCH =
	"return [...(routesManifest.headers ?? []), ...(routesManifest.onMatchHeaders ?? [])];";

/**
 * Next.js puts the `x-nextjs-deployment-id` header for RSC and `_next/data`
 * responses in `onMatchHeaders` of `routes-manifest.json`, not `headers`,
 * and sets it itself only when it renders the response. OpenNext (through at
 * least `@opennextjs/aws` 4.1.15) reads only `headers`, so a page answered
 * from the cache (`nextjs.cache: static`) carried no deployment id, and the
 * client router threw away every prefetch as coming from another build:
 * each click on a prefetched link fetched the page again. Apply
 * `onMatchHeaders` together with `headers`, which OpenNext matches the same
 * way (`has` conditions included) on every response.
 *
 * Returns the adapter files that were patched.
 */
export async function patchOpenNextOnMatchHeaders(
	dirs: string[],
): Promise<string[]> {
	const patched: string[] = [];
	const seen = new Set<string>();
	for (const dir of dirs) {
		let file: string;
		try {
			const cloudflare = await realpath(
				join(dir, "node_modules", "@opennextjs", "cloudflare", "package.json"),
			);
			file = await realpath(
				createRequire(cloudflare).resolve(
					"@opennextjs/aws/adapters/config/util.js",
				),
			);
		} catch {
			continue;
		}
		if (seen.has(file)) {
			continue;
		}
		seen.add(file);
		const contents = await readFile(file, "utf-8");
		const start = contents.indexOf("export function loadConfigHeaders(");
		const end = contents.indexOf("\n}", start);
		if (start === -1 || end === -1) {
			continue;
		}
		const body = contents.slice(start, end);
		if (
			body.includes("onMatchHeaders") ||
			!body.includes(CONFIG_HEADERS_RETURN)
		) {
			continue;
		}
		// Swap in a new file instead of writing in place: package managers
		// hard-link node_modules files to their shared content store.
		const staged = `${file}.ploy-${String(process.pid)}`;
		await writeFile(
			staged,
			contents.slice(0, start) +
				body.replace(CONFIG_HEADERS_RETURN, CONFIG_HEADERS_WITH_ON_MATCH) +
				contents.slice(end),
			"utf-8",
		);
		await rename(staged, file);
		patched.push(file);
	}
	return patched;
}

/**
 * Paths to check for Ploy handlers file (queue/workflow/cron handlers).
 *
 * This enables zero-config queue message, workflow, and scheduled (cron)
 * handlers for Next.js apps. Place your handlers in a `ploy.ts` or `ploy.js`
 * file that exports a default object with `message`, `workflows`, and/or
 * `scheduled` properties. Next.js apps that pair the frontend with a worker
 * entry (`worker/index.ts`, the same convention the Vite integration uses)
 * are picked up as a fallback so their `scheduled`/`message` handlers keep
 * working in production, where the deployed module is the Next.js server.
 *
 * Search order (first match wins):
 * 1. `ploy.ts` / `ploy.js` - Project root
 * 2. `src/ploy.ts` / `src/ploy.js` - Source directory
 * 3. `app/ploy.ts` / `app/ploy.js` - Next.js app directory
 * 4. `worker/index.ts` / `worker/index.js` / `worker/index.mts` /
 *    `worker/index.mjs` - Worker entry for Next.js + worker combos
 *
 * @example
 * ```typescript
 * // ploy.ts
 * import type { Ploy } from "@meetploy/types";
 *
 * export default {
 *   message(event, env, ctx) {
 *     console.log("Received:", event.payload);
 *   },
 *   workflows: {
 *     myWorkflow({ input, env, step }) {
 *       return step.run("process", () => input * 2);
 *     }
 *   }
 * } satisfies Ploy<Env>;
 * ```
 */
const PLOY_HANDLERS_PATHS = [
	"ploy.ts",
	"ploy.js",
	"src/ploy.ts",
	"src/ploy.js",
	"app/ploy.ts",
	"app/ploy.js",
	"worker/index.ts",
	"worker/index.js",
	"worker/index.mts",
	"worker/index.mjs",
];

/**
 * Check if a Ploy handlers file exists in the project.
 * Returns the path if found, null otherwise.
 */
export async function findPloyHandlersFile(
	workingDir: string,
): Promise<string | null> {
	for (const relativePath of PLOY_HANDLERS_PATHS) {
		const fullPath = join(workingDir, relativePath);
		try {
			await access(fullPath);
			return relativePath;
		} catch {
			// File doesn't exist, continue checking
		}
	}
	return null;
}

const HANDLER_EXPORT_PATTERNS = [
	/(?:^|[\s,{])(?:async\s+)?(?:scheduled|email|message)\s*\(/m,
	/(?:^|[\s,{])(?:scheduled|email|message)\s*:\s*(?:async\b|function\b|\()/m,
	/(?:^|[\s,{])(?:workflows|auth)\s*:\s*\{/m,
];

const MAX_HANDLERS_FAILURE_CHARS = 4000;

function hasEntries(record: Record<string, unknown> | undefined): boolean {
	return record !== undefined && Object.keys(record).length > 0;
}

/**
 * Why the deployment cannot work without its handlers bundle, or null when
 * the handlers file may be unrelated to Ploy. Cron, workflow, queue, timer
 * and inbound email deliveries reach a Next.js app only through handlers.js,
 * so a failed bundle there would ship a deployment that silently drops them.
 */
export function ployHandlersRequirement(
	ployConfig: PloyConfig | null | undefined,
	source: string,
): string | null {
	const declared = [
		hasEntries(ployConfig?.cron) ? "cron" : null,
		hasEntries(ployConfig?.workflow) ? "workflow" : null,
		hasEntries(ployConfig?.queue) ? "queue" : null,
		hasEntries(ployConfig?.timer) ? "timer" : null,
		ployConfig?.email?.receive?.length || ployConfig?.email?.inbox
			? "email receive"
			: null,
	].filter((name): name is string => name !== null);
	if (declared.length > 0) {
		return `ploy.yaml declares ${declared.join(", ")}`;
	}
	if (HANDLER_EXPORT_PATTERNS.some((pattern) => pattern.test(source))) {
		return "it exports Ploy handlers (scheduled, email, message, workflows or auth)";
	}
	return null;
}

interface BundlePloyHandlersOptions {
	workingDir: string;
	outputDir: string;
	handlersFile: string;
	packageManager: PackageManagerConfig;
	environmentVariables?: Record<string, string>;
	deploymentId?: string;
	ployConfig?: PloyConfig | null;
}

/**
 * Bundles the Ploy handlers file as handlers.js. A failure fails the build
 * when the deployment needs the handlers, and only warns otherwise.
 */
async function bundlePloyHandlers({
	workingDir,
	outputDir,
	handlersFile,
	packageManager,
	environmentVariables,
	deploymentId,
	ployConfig,
}: BundlePloyHandlersOptions): Promise<boolean> {
	logger.info("Found Ploy handlers file", { handlersFile });
	if (deploymentId) {
		await addLogEntry(
			deploymentId,
			BuildLogLevel.INFO,
			`Found Ploy handlers file: ${handlersFile}`,
		);
	}

	const handlersEntryPoint = join(workingDir, handlersFile);
	const requirement = ployHandlersRequirement(
		ployConfig,
		await readFile(handlersEntryPoint, "utf-8"),
	);
	const esbuildCommand = getRunCommand(
		packageManager.name as PackageManagerName,
		`esbuild ${handlersEntryPoint} --bundle --format=esm --platform=neutral --main-fields=module,main --target=es2022 --outfile=${join(outputDir, "handlers.js")} --external:cloudflare:* --external:node:*`,
	);

	if (deploymentId) {
		await addLogEntry(
			deploymentId,
			BuildLogLevel.INFO,
			"Bundling Ploy handlers...",
		);
	}

	const startTime = Date.now();
	let failure: string;
	try {
		const result = await execStream(esbuildCommand, {
			cwd: workingDir,
			env: {
				...(environmentVariables ?? {}),
				NODE_ENV: "production",
			},
			deploymentId,
			command: esbuildCommand,
		});
		if (result.exitCode === 0) {
			const duration = Date.now() - startTime;
			logger.info("Ploy handlers bundled successfully", { duration });
			if (deploymentId) {
				await addLogEntry(
					deploymentId,
					BuildLogLevel.INFO,
					`Ploy handlers bundled in ${String(duration)}ms`,
				);
			}
			await compactWorkerFile({
				file: join(outputDir, "handlers.js"),
				workingDir,
				deploymentId,
			});
			return true;
		}
		failure = String(result.stderr);
	} catch (error) {
		failure = error instanceof Error ? error.message : String(error);
	}
	failure = failure.trim().slice(-MAX_HANDLERS_FAILURE_CHARS);

	if (requirement) {
		throw new Error(
			`Failed to bundle Ploy handlers from ${handlersFile}, which this deployment needs because ${requirement}. Deploying without them would drop its cron, queue, workflow, email and auth hook deliveries.\n${failure}`,
		);
	}

	logger.warn("Failed to bundle Ploy handlers", { error: failure });
	if (deploymentId) {
		await addLogEntry(
			deploymentId,
			BuildLogLevel.WARNING,
			`Failed to bundle Ploy handlers from ${handlersFile}; this deployment has no Ploy handlers: ${failure}`,
		);
	}
	return false;
}

export interface BuildNextJsOptions {
	workingDir: string;
	buildCommandDir: string;
	projectDir: string;
	packageManager: PackageManagerConfig;
	customBuildCommand?: string;
	environmentVariables?: Record<string, string>;
	deploymentId?: string;
	ployConfig?: PloyConfig | null;
}

export async function setupNextJsProject(
	options: BuildNextJsOptions,
): Promise<void> {
	const { workingDir, projectDir, packageManager, deploymentId, ployConfig } =
		options;

	// Only exact, unmodified Ploy templates are safe to regenerate.
	const generatedHeader =
		"// Generated by Ploy. Modified configurations are preserved.\n";
	const cacheReader = `${generatedHeader}import { defineCloudflareConfig, getCloudflareContext } from "@opennextjs/cloudflare";
import staticAssetsCache from "@opennextjs/cloudflare/overrides/incremental-cache/static-assets-incremental-cache";

const readCache: typeof staticAssetsCache.get = async (key, cacheType) => {
  if (cacheType !== undefined && cacheType !== "cache") return null;
  const { ployRequestMethod } = getCloudflareContext() as { ployRequestMethod?: string };
  if (ployRequestMethod !== "GET" && ployRequestMethod !== "HEAD") return null;
  return staticAssetsCache.get(key, cacheType);
};
`;
	const defaultOpenNextConfig = `${cacheReader}
const prerenderedImages = {
  name: "ploy-prerendered-images",
  get: readCache,
  async set() {},
  async delete() {},
};

export default defineCloudflareConfig({ incrementalCache: prerenderedImages });
`;
	const staticOpenNextConfig = `${cacheReader}
const readStaticCache: typeof staticAssetsCache.get = async (key, cacheType) => {
  if (cacheType === undefined || cacheType === "cache") return readCache(key, cacheType);
  return staticAssetsCache.get(key, cacheType);
};
const staticAssetsIncrementalCache = {
  name: staticAssetsCache.name,
  get: readStaticCache,
  set: staticAssetsCache.set.bind(staticAssetsCache),
  delete: staticAssetsCache.delete.bind(staticAssetsCache),
};
export default defineCloudflareConfig({
  incrementalCache: staticAssetsIncrementalCache,
  enableCacheInterception: true,
});
`;
	const isrOpenNextConfig = `${generatedHeader}import { defineCloudflareConfig, getCloudflareContext } from "@opennextjs/cloudflare";
import staticAssetsCache from "@opennextjs/cloudflare/overrides/incremental-cache/static-assets-incremental-cache";
import { createPloyIsrOverrides } from "./${NEXTJS_ISR_OVERRIDES_FILE}";

const { incrementalCache, tagCache, queue } = createPloyIsrOverrides({ getCloudflareContext, staticAssetsCache });

export default defineCloudflareConfig({
  incrementalCache,
  tagCache,
  queue,
  enableCacheInterception: true,
});
`;
	const openNextConfigPath = join(workingDir, "open-next.config.ts");
	let existingConfig: string | undefined;
	try {
		existingConfig = await readFile(openNextConfigPath, "utf-8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
			throw error;
		}
	}
	const legacyDefaultConfig = `${generatedHeader}import { defineCloudflareConfig } from "@opennextjs/cloudflare";

export default defineCloudflareConfig({});
`;
	const legacyStaticConfig = `${generatedHeader}import { defineCloudflareConfig } from "@opennextjs/cloudflare";
import staticAssetsIncrementalCache from "@opennextjs/cloudflare/overrides/incremental-cache/static-assets-incremental-cache";

export default defineCloudflareConfig({
  incrementalCache: staticAssetsIncrementalCache,
  enableCacheInterception: true,
});
`;
	const generatedConfigs = [
		defaultOpenNextConfig,
		staticOpenNextConfig,
		legacyDefaultConfig,
		legacyStaticConfig,
		isrOpenNextConfig,
	];
	const usesGeneratedConfig =
		existingConfig === undefined || generatedConfigs.includes(existingConfig);
	if (!usesGeneratedConfig) {
		if (ployConfig?.nextjs?.cache !== undefined) {
			throw new Error(
				"Remove nextjs.cache from ploy.yaml to use your open-next.config.ts, or remove open-next.config.ts to use Ploy's cache policy. User OpenNext configuration is never overwritten.",
			);
		}
		logger.info("Preserved project open-next.config.ts");
	} else if (ployConfig?.nextjs?.cache === "isr") {
		await writeNextJsIsrOverrides(workingDir);
		await writeFile(openNextConfigPath, isrOpenNextConfig, "utf-8");
		logger.info("Created open-next.config.ts with the ISR cache");
	} else {
		await writeFile(
			openNextConfigPath,
			ployConfig?.nextjs?.cache === "static"
				? staticOpenNextConfig
				: defaultOpenNextConfig,
			"utf-8",
		);
		logger.info("Created open-next.config.ts");
	}

	// Get compatibility flags and date from config or use defaults
	const compatibilityFlags = ployConfig
		? getCompatibilityFlags(ployConfig)
		: DEFAULT_COMPATIBILITY_FLAGS;
	const compatibilityDate = ployConfig
		? getCompatibilityDate(ployConfig)
		: DEFAULT_COMPATIBILITY_DATE;

	const wranglerConfig = `{
	"$schema": "node_modules/wrangler/config-schema.json",
	"name": "next-app",
	"main": ".open-next/worker.js",
	"keep_names": false,
	"compatibility_flags": ${JSON.stringify(compatibilityFlags)},
	"compatibility_date": "${compatibilityDate}",
	"assets": {
		"binding": "ASSETS",
		"directory": ".open-next/assets",
		"run_worker_first": ${JSON.stringify(ployConfig?.assets?.run_worker_first ?? true)}
	}
}
`;

	await writeFile(join(workingDir, "wrangler.json"), wranglerConfig, "utf-8");

	logger.info("Created wrangler.json");

	// With `ai: true`, register Ploy's AI gateway as the AI SDK default provider
	// so apps that pass bare model ids (`model: "anthropic/claude-sonnet-5"`)
	// reach Ploy instead of the Vercel AI Gateway, without any app-side change.
	if (ployConfig?.ai) {
		const aiProviderResult = await ensureAiSdkProvider({
			workingDir,
			projectDir,
		});
		const message = describeAiSdkProviderResult(aiProviderResult);

		logger.info(message, { outcome: aiProviderResult.outcome });
		if (deploymentId) {
			await addLogEntry(deploymentId, BuildLogLevel.INFO, message);
		}
	}

	// Check which packages need to be installed
	const packagesToAdd: string[] = [];

	// Check if @opennextjs/cloudflare is already installed
	const opennextPath = join(
		projectDir,
		"node_modules",
		"@opennextjs",
		"cloudflare",
	);
	try {
		await access(opennextPath);
		logger.info("@opennextjs/cloudflare already installed");
		if (deploymentId) {
			await addLogEntry(
				deploymentId,
				BuildLogLevel.INFO,
				"@opennextjs/cloudflare already installed",
			);
		}
	} catch {
		packagesToAdd.push(`@opennextjs/cloudflare@${OPENNEXT_CLOUDFLARE_VERSION}`);
	}

	// Check if wrangler is already installed (peer dependency of @opennextjs/cloudflare)
	const wranglerPath = join(projectDir, "node_modules", "wrangler");
	try {
		await access(wranglerPath);
		logger.info("wrangler already installed");
		if (deploymentId) {
			await addLogEntry(
				deploymentId,
				BuildLogLevel.INFO,
				"wrangler already installed",
			);
		}
	} catch {
		packagesToAdd.push(`wrangler@${NEXTJS_WRANGLER_VERSION}`);
	}

	if (packagesToAdd.length > 0) {
		const isWorkspace =
			packageManager.name === "pnpm" && (await isPnpmWorkspace(projectDir));
		if (isWorkspace) {
			logger.debug("Detected pnpm workspace");
		}

		const addCommand = getAddDevDependencyCommand(
			packageManager.name as PackageManagerName,
			packagesToAdd,
			isWorkspace,
		);

		const packagesStr = packagesToAdd.join(", ");
		if (deploymentId) {
			await addLogEntry(
				deploymentId,
				BuildLogLevel.INFO,
				`Adding ${packagesStr}...`,
			);
		}

		logger.info("Adding build dependencies", {
			packages: packagesToAdd,
			packageManager: packageManager.name,
			isWorkspace,
		});

		const addStartTime = Date.now();
		const addResult = await execStream(addCommand, {
			cwd: projectDir,
			deploymentId,
			command: addCommand,
			// Use NODE_ENV=development to ensure devDependencies are not pruned
			env: { NODE_ENV: "development" },
		});

		if (addResult.exitCode !== 0) {
			throw new Error(`Failed to add ${packagesStr}: ${addResult.stderr}`);
		}

		const addDuration = Date.now() - addStartTime;
		if (deploymentId) {
			await addLogEntry(
				deploymentId,
				BuildLogLevel.INFO,
				`${packagesStr} added in ${addDuration}ms`,
				addCommand,
			);
		}
	}

	const patched = await patchOpenNextPreviewProps([projectDir, workingDir]);
	await patchOpenNextAssetResolver([projectDir, workingDir]);
	const patchedHeaders = await patchOpenNextOnMatchHeaders([
		projectDir,
		workingDir,
	]);
	if (patchedHeaders.length > 0) {
		const message =
			"Patched @opennextjs/aws to send the deployment id on cached pages (routes-manifest onMatchHeaders)";
		logger.info(message, { files: patchedHeaders });
		if (deploymentId) {
			await addLogEntry(deploymentId, BuildLogLevel.INFO, message);
		}
	}
	if (usesGeneratedConfig) {
		await patchOpenNextRequestContext([projectDir, workingDir]);
	}
	if (patched.length > 0) {
		const message =
			"Patched @opennextjs/cloudflare to bundle Next.js 16.4 preview props (opennextjs/opennextjs-cloudflare#1356)";
		logger.info(message, { files: patched });
		if (deploymentId) {
			await addLogEntry(deploymentId, BuildLogLevel.INFO, message);
		}
	}
}

export interface BuildNextJsResult {
	outputDir: string;
	hasHandlers: boolean;
	assetConfig: FrameworkAssetConfig;
}

export async function buildNextJsProject(
	options: BuildNextJsOptions,
	nextConfigFile: string,
): Promise<BuildNextJsResult> {
	const {
		workingDir,
		buildCommandDir,
		packageManager,
		customBuildCommand,
		environmentVariables,
		deploymentId,
	} = options;

	// Modify next.config to set output: 'standalone'
	const standalone = await modifyNextConfigForStandalone(
		workingDir,
		nextConfigFile,
		deploymentId,
	);

	// Only run custom build command separately if provided
	// Otherwise, let opennextjs-cloudflare handle the entire Next.js build
	// to avoid path computation issues in monorepos
	if (customBuildCommand) {
		if (deploymentId) {
			await addLogEntry(
				deploymentId,
				BuildLogLevel.INFO,
				`Running custom build command: ${customBuildCommand}...`,
			);
		}

		logger.info("Running custom build command", {
			packageManager: packageManager.name,
			buildCommand: customBuildCommand,
			buildCommandDir,
		});

		const customBuildStartTime = Date.now();
		const customBuildResult = await execStream(customBuildCommand, {
			cwd: buildCommandDir,
			env: {
				...(environmentVariables ?? {}),
				NODE_ENV: "production",
				// --skipNextBuild bypasses OpenNext's standalone default. Supply it
				// to Next itself when the config cannot safely be rewritten.
				...(standalone === "unresolved"
					? { NEXT_PRIVATE_STANDALONE: "true" }
					: {}),
			},
			deploymentId,
			command: customBuildCommand,
		});

		if (customBuildResult.exitCode !== 0) {
			throw new Error(
				`Custom build failed: ${String(customBuildResult.stderr)}`,
			);
		}

		const customBuildDuration = Date.now() - customBuildStartTime;
		logger.info("Custom build completed");

		if (deploymentId) {
			await addLogEntry(
				deploymentId,
				BuildLogLevel.INFO,
				`Custom build completed in ${String(customBuildDuration)}ms`,
				customBuildCommand,
			);
		}

		// Log .next directory size
		const duCommand = "du -sh .next";
		const duResult = await execStream(duCommand, {
			cwd: workingDir,
			deploymentId,
			command: duCommand,
		});

		if (duResult.exitCode === 0) {
			const sizeOutput = String(duResult.stdout).trim();
			logger.info(".next directory size", { size: sizeOutput });

			if (deploymentId) {
				await addLogEntry(
					deploymentId,
					BuildLogLevel.INFO,
					`.next directory size: ${String(sizeOutput)}`,
					duCommand,
				);
			}
		}
	}

	const nextMajor = await readNextMajorVersion(workingDir, options.projectDir);
	const allowUnsupportedNext = allowsUnsupportedNextMajor(nextMajor);
	if (allowUnsupportedNext) {
		const warning = `Next.js ${String(nextMajor)} is past the Next.js support window and no longer receives security fixes. Building it anyway; upgrade to a supported Next.js major.`;
		logger.warn(warning);
		if (deploymentId) {
			await addLogEntry(deploymentId, BuildLogLevel.WARNING, warning);
		}
	}

	// Only skip Next.js build if we already ran a custom build command
	const buildCommand = [
		process.execPath,
		await resolveOpenNextCli(workingDir),
		"build",
		...(customBuildCommand ? ["--skipNextBuild"] : []),
		...(allowUnsupportedNext ? ["--dangerouslyUseUnsupportedNextVersion"] : []),
	];

	if (deploymentId) {
		await addLogEntry(
			deploymentId,
			BuildLogLevel.INFO,
			"Running opennextjs-cloudflare build...",
		);
	}

	logger.info("Running opennextjs-cloudflare build", {
		packageManager: packageManager.name,
	});

	const buildStartTime = Date.now();
	const buildResult = await execStream(buildCommand, {
		cwd: workingDir,
		env: {
			...(environmentVariables ?? {}),
			NODE_ENV: "production",
		},
		deploymentId,
		command: "opennextjs-cloudflare build",
	});

	if (buildResult.exitCode !== 0) {
		throw new Error(`Build failed: ${String(buildResult.stderr)}`);
	}

	const buildDuration = Date.now() - buildStartTime;
	logger.info("Build completed");

	if (deploymentId) {
		await addLogEntry(
			deploymentId,
			BuildLogLevel.INFO,
			`Build completed in ${String(buildDuration)}ms`,
			"opennextjs-cloudflare build",
		);
	}

	if (options.ployConfig?.nextjs?.cache === "static") {
		await prepareNextJsStaticCache(workingDir);
	} else if (options.ployConfig?.nextjs?.cache === "isr") {
		await prepareNextJsStaticCache(workingDir, "isr");
	} else {
		await populateImmutableImageCache(workingDir);
	}

	const wranglerBuildCommand = getRunCommand(
		packageManager.name as PackageManagerName,
		"wrangler build",
	);

	if (deploymentId) {
		await addLogEntry(
			deploymentId,
			BuildLogLevel.INFO,
			"Running wrangler build to bundle worker...",
		);
	}

	logger.info("Running wrangler build", {
		packageManager: packageManager.name,
	});

	const wranglerBuildStartTime = Date.now();
	const wranglerBuildResult = await execStream(wranglerBuildCommand, {
		cwd: workingDir,
		env: {
			...(environmentVariables ?? {}),
			NODE_ENV: "production",
		},
		deploymentId,
		command: wranglerBuildCommand,
	});

	if (wranglerBuildResult.exitCode !== 0) {
		throw new Error(
			`Wrangler build failed: ${String(wranglerBuildResult.stderr)}`,
		);
	}

	const wranglerBuildDuration = Date.now() - wranglerBuildStartTime;
	logger.info("Wrangler build completed");

	if (deploymentId) {
		await addLogEntry(
			deploymentId,
			BuildLogLevel.INFO,
			`Wrangler build completed in ${String(wranglerBuildDuration)}ms`,
			wranglerBuildCommand,
		);
	}

	const outputDir = join(workingDir, "dist");
	await compactWorkerFile({
		file: join(outputDir, "worker.js"),
		workingDir,
		sourceMap: true,
		deploymentId,
	});

	// Copy WASM and binary module files from .open-next to dist
	// Wrangler doesn't automatically copy these files when bundling.
	// This includes .wasm files (e.g. resvg.wasm, yoga.wasm from @vercel/og)
	// and .bin files (e.g. .ttf.bin font files used by @vercel/og's getFallbackFont)
	const openNextDir = join(workingDir, ".open-next");
	try {
		const copyBinaryModules = async (sourceDir: string, targetDir: string) => {
			const entries = await readdir(sourceDir, { withFileTypes: true });
			for (const entry of entries) {
				const sourcePath = join(sourceDir, entry.name);
				if (entry.isDirectory()) {
					await copyBinaryModules(sourcePath, targetDir);
				} else if (
					entry.isFile() &&
					(entry.name.endsWith(".wasm") || entry.name.endsWith(".bin"))
				) {
					const targetPath = join(targetDir, entry.name);
					await copyFile(sourcePath, targetPath);
					logger.info("Copied binary module file", {
						from: sourcePath,
						to: targetPath,
					});
					if (deploymentId) {
						await addLogEntry(
							deploymentId,
							BuildLogLevel.INFO,
							`Copied binary module: ${entry.name}`,
						);
					}
				}
			}
		};

		await copyBinaryModules(openNextDir, outputDir);
	} catch (error) {
		logger.warn("Failed to copy binary module files", {
			error: error instanceof Error ? error.message : String(error),
		});
	}

	// Log dist directory size
	const distDuCommand = "du -sh dist";
	const distDuResult = await execStream(distDuCommand, {
		cwd: workingDir,
		deploymentId,
		command: distDuCommand,
	});

	if (distDuResult.exitCode === 0) {
		const distSizeOutput = String(distDuResult.stdout).trim();
		logger.info("dist directory size", { size: distSizeOutput });

		if (deploymentId) {
			await addLogEntry(
				deploymentId,
				BuildLogLevel.INFO,
				`dist directory size: ${String(distSizeOutput)}`,
				distDuCommand,
			);
		}
	}

	try {
		await access(outputDir);
		const distContents = await readdir(outputDir);
		logger.info("dist directory contents", {
			outputDir,
			contents: distContents,
			count: distContents.length,
		});

		if (deploymentId) {
			await addLogEntry(
				deploymentId,
				BuildLogLevel.INFO,
				`dist directory contains ${String(distContents.length)} items: ${distContents.join(", ")}`,
			);
		}

		// Check assets directory
		const assetsDir = join(outputDir, "assets");
		try {
			await access(assetsDir);
			const assetsContents = await readdir(assetsDir);
			logger.info("dist/assets directory contents", {
				assetsDir,
				contents: assetsContents.slice(0, 20), // First 20 items
				count: assetsContents.length,
			});

			if (deploymentId) {
				await addLogEntry(
					deploymentId,
					BuildLogLevel.INFO,
					`dist/assets directory contains ${String(assetsContents.length)} items`,
				);
			}
		} catch {
			logger.warn("dist/assets directory not found");
			if (deploymentId) {
				await addLogEntry(
					deploymentId,
					BuildLogLevel.WARNING,
					"dist/assets directory not found - assets may not be available",
				);
			}
		}
	} catch (error) {
		logger.error(
			"dist directory not found or not accessible",
			error instanceof Error ? error : new Error(String(error)),
		);
		throw new Error(
			`dist output directory not found at ${outputDir}: ${String(error)}`,
		);
	}

	const handlersFile = await findPloyHandlersFile(workingDir);
	const hasHandlers = handlersFile
		? await bundlePloyHandlers({
				workingDir,
				outputDir,
				handlersFile,
				packageManager,
				environmentVariables,
				deploymentId,
				ployConfig: options.ployConfig,
			})
		: false;

	const assetConfig = await writeFrameworkAssetManifest(
		outputDir,
		"worker.js",
		options.ployConfig,
		options.ployConfig?.nextjs?.cache === "isr" ? { nextjsCache: "isr" } : {},
	);
	return { outputDir, hasHandlers, assetConfig };
}
/**
 * Writes the OpenNext overrides the `isr` config imports, next to it. They
 * are a sibling file rather than an `@meetploy/nextjs` import because the
 * config is compiled with the app's own dependencies.
 */
export async function writeNextJsIsrOverrides(
	workingDir: string,
): Promise<void> {
	await mkdir(dirname(join(workingDir, NEXTJS_ISR_OVERRIDES_FILE)), {
		recursive: true,
	});
	await writeFile(
		join(workingDir, NEXTJS_ISR_OVERRIDES_FILE),
		NEXTJS_ISR_OVERRIDES_CODE,
		"utf-8",
	);
	await writeFile(
		join(workingDir, NEXTJS_ISR_OVERRIDES_TYPES_FILE),
		NEXTJS_ISR_OVERRIDES_TYPES,
		"utf-8",
	);
}

/**
 * Stages the build-time prerenders as deployment assets: the read-only cache
 * of `static`, and the seed `isr` falls back to on a miss. Only `static`
 * refuses revalidating routes, which it would freeze.
 */
export async function prepareNextJsStaticCache(
	workingDir: string,
	cache: "static" | "isr" = "static",
): Promise<void> {
	const manifest = JSON.parse(
		await readFile(join(workingDir, ".next/prerender-manifest.json"), "utf-8"),
	) as {
		routes: Record<string, { initialRevalidateSeconds: number | false }>;
		dynamicRoutes: Record<string, { fallbackRevalidate?: number | false }>;
	};
	const revalidating =
		Object.entries(manifest.routes).find(
			([, route]) => typeof route.initialRevalidateSeconds === "number",
		) ??
		Object.entries(manifest.dynamicRoutes).find(
			([, route]) => typeof route.fallbackRevalidate === "number",
		);
	if (revalidating && cache === "static") {
		throw new Error(
			`nextjs.cache: static is read-only and does not support ISR (${revalidating[0]}). Remove revalidation or disable the static cache.`,
		);
	}
	// OpenNext's build command does not populate static cache assets. Its
	// populateCache command copies these same files before preview/deploy;
	// Ploy uploads assets itself instead of using those commands.
	await cp(
		join(workingDir, ".open-next/cache"),
		join(workingDir, ".open-next/assets/cdn-cgi/_next_cache"),
		{ recursive: true },
	);
}
export async function patchOpenNextAssetResolver(
	dirs: string[],
): Promise<void> {
	const seen = new Set<string>();
	for (const dir of dirs) {
		let file: string;
		try {
			file = await realpath(
				join(
					dir,
					"node_modules/@opennextjs/cloudflare/dist/api/overrides/asset-resolver/index.js",
				),
			);
		} catch {
			continue;
		}
		if (seen.has(file)) {
			continue;
		}
		seen.add(file);
		const contents = await readFile(file, "utf-8");
		// OpenNext 1.20.10 creates a never-ending stream for a bodyless GET 304.
		const guard = 'if (method === "HEAD") {';
		if (!contents.includes(guard)) {
			continue;
		}
		const staged = `${file}.ploy-${String(process.pid)}`;
		await writeFile(
			staged,
			contents.replace(
				guard,
				'if (method === "HEAD" || response.status === 304) {',
			),
			"utf-8",
		);
		await rename(staged, file);
	}
}
export async function patchOpenNextRequestContext(
	dirs: string[],
): Promise<void> {
	const seen = new Set<string>();
	for (const dir of dirs) {
		let file: string;
		try {
			file = await realpath(
				join(
					dir,
					"node_modules/@opennextjs/cloudflare/dist/cli/templates/init.js",
				),
			);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				continue;
			}
			throw error;
		}
		if (seen.has(file)) {
			continue;
		}
		seen.add(file);
		const contents = await readFile(file, "utf-8");
		const context =
			"cloudflareContextALS.run({ env, ctx, cf: request.cf }, handler)";
		const methodContext =
			"cloudflareContextALS.run({ env, ctx, cf: request.cf, ployRequestMethod: request.method }, handler)";
		if (contents.includes(methodContext)) {
			continue;
		}
		if (!contents.includes(context)) {
			throw new Error(
				"Unsupported OpenNext request context: cannot safely read prerendered cache",
			);
		}
		const staged = `${file}.ploy-${String(process.pid)}`;
		await writeFile(staged, contents.replace(context, methodContext), "utf-8");
		await rename(staged, file);
	}
}

/**
 * Next.js majors that OpenNext rejects as past the Next.js team's two-year
 * support window but that Ploy still builds, with a warning in the build log.
 * Next.js 15 left that window in October 2026 while most deployed apps still
 * ran it; failing every one of their builds is worse than warning.
 */
export const ALLOWED_UNSUPPORTED_NEXT_MAJORS: readonly number[] = [15];

export function allowsUnsupportedNextMajor(major: number | undefined): boolean {
	return major !== undefined && ALLOWED_UNSUPPORTED_NEXT_MAJORS.includes(major);
}

/**
 * Major version of the Next.js the app installs, or undefined when unknown.
 * Looks in `workingDir` and its parents up to `projectDir` (the checkout
 * root, where package managers hoist workspace dependencies), never above.
 */
export async function readNextMajorVersion(
	workingDir: string,
	projectDir: string,
): Promise<number | undefined> {
	// Walk node_modules by hand: require resolution also searches NODE_PATH,
	// which can point at the builder's own Next.js rather than the app's.
	const root = resolve(projectDir);
	for (let dir = resolve(workingDir); ; dir = dirname(dir)) {
		let manifest: string;
		try {
			manifest = await readFile(
				join(dir, "node_modules/next/package.json"),
				"utf-8",
			);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (
				(code !== "ENOENT" && code !== "ENOTDIR") ||
				dir === root ||
				!dir.startsWith(`${root}${sep}`)
			) {
				return undefined;
			}
			continue;
		}
		// A broken manifest is the app's own; never fall back to a parent's.
		try {
			const { version } = JSON.parse(manifest) as { version?: unknown };
			const major = Number(/^(\d+)\./.exec(String(version))?.[1]);
			return Number.isSafeInteger(major) ? major : undefined;
		} catch {
			return undefined;
		}
	}
}

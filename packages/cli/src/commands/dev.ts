/**
 * Dev Command - Start the local development server
 *
 * Detects the project kind (workspace, Next.js, Cloudflare Vite, or worker)
 * and starts the matching dev setup.
 */

import { existsSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

import { Command } from "commander";

import {
	ensureAgentRulesForProjects,
	getChangedAgentFiles,
} from "@/generate-agent-files.js";
import { parseIntStrict } from "@/lib/cli.js";
import { setupNextJsAi } from "@/lib/next-ai.js";
import { spawnNextDev } from "@/lib/next-dev.js";
import {
	ployHandlerRouteHint,
	waitForPloyHandler,
} from "@/lib/ploy-handler.js";
import {
	isCloudflareViteProject,
	startCloudflareViteDev as startCloudflareViteDevHelper,
} from "@/lib/vite-dev.js";

import type { PloyConfig } from "@meetploy/tools/cli";

export interface DevCommandOptions {
	port?: number;
	host?: string;
	config?: string;
	watch: boolean;
	verbose?: boolean;
	dashboardPort?: number;
	project?: string[];
}

function parseProjectList(value: string): string[] {
	return value
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean);
}

export function createDevCommand(): Command {
	return (
		new Command("dev")
			.description("Start development server")
			// -h is taken by --host (matching the original CLI), so help is --help only
			.helpOption("--help", "Show this help message")
			.option("-p, --port <port>", "Port to listen on", parseIntStrict)
			.option("-h, --host <host>", "Host to bind to")
			.option("-c, --config <path>", "Path to config file (default: ploy.yaml)")
			.option("--no-watch", "Disable file watching")
			.option("-v, --verbose", "Verbose output")
			.option(
				"--dashboard-port <port>",
				"Port for the Ploy dashboard",
				parseIntStrict,
			)
			.option(
				"--project <projects>",
				"Only run the given workspace projects (comma-separated)",
				parseProjectList,
			)
			.action(async (options: DevCommandOptions) => {
				await devCommand(options);
			})
	);
}

/**
 * Detect if the project is a Next.js project by checking:
 * 1. ploy.yaml has kind: nextjs
 * 2. next.config.* file exists
 */
async function isNextJsProject(
	projectDir: string,
	configPath?: string,
): Promise<boolean> {
	// Check ploy.yaml for kind: nextjs
	const { readPloyConfig } = await import("@meetploy/tools/cli");
	try {
		const config = await readPloyConfig(projectDir, configPath);
		if (config?.kind === "nextjs") {
			return true;
		}
	} catch {
		// Config might not exist, continue checking for next.config
	}

	// Check for next.config.* files
	const nextConfigFiles = [
		"next.config.ts",
		"next.config.js",
		"next.config.mts",
		"next.config.mjs",
	];

	for (const file of nextConfigFiles) {
		if (existsSync(join(projectDir, file))) {
			return true;
		}
	}

	return false;
}

/**
 * Start Next.js dev server along with the Ploy dashboard
 */
async function startNextJsDev(options: {
	port?: number;
	host?: string;
	config?: string;
	verbose: boolean;
	dashboardPort?: number;
}): Promise<void> {
	const projectDir = process.cwd();
	const nextPort = options.port ?? 3000;
	const dashboardPort = options.dashboardPort ?? nextPort + 1000;

	// Cron triggers are delivered to the Next.js dev server's Ploy handler
	// route, which dispatches them to the project's `scheduled` handler —
	// the local counterpart of the deployed handlers module.
	const cronWorkerUrl = `http://localhost:${String(nextPort)}/ploy-handler`;

	// Resolved before the dashboard starts: an unauthenticated CLI or an
	// unresolvable project fails here, and failing before anything is listening
	// keeps the process from hanging on an orphaned mock server.
	const aiEnv = await setupNextJsAi({
		projectDir,
		configPath: options.config,
	});

	// Start the dashboard/mock server
	const { startDevDashboard } = await import("@meetploy/emulator");
	const dashboard = await startDevDashboard({
		configPath: options.config,
		port: dashboardPort,
		verbose: options.verbose,
		cronWorkerUrl,
	});

	console.log(
		`\n  Ploy Dashboard: http://${options.host ?? "localhost"}:${dashboard.port}`,
	);

	console.log(`  Starting Next.js dev server...`);

	const nextProcess = spawnNextDev({
		projectDir,
		port: nextPort,
		host: options.host,
		dashboardUrl: `http://localhost:${dashboard.port}`,
		env: aiEnv,
	});

	// Hold the first tick until the dev server answers, so a schedule that is
	// due right away isn't recorded as a failed execution against a port
	// nothing is listening on yet.
	if (dashboard.hasCrons) {
		void waitForPloyHandler(cronWorkerUrl).then((status) => {
			if (status === "ready") {
				dashboard.startCrons();
				return;
			}
			console.warn(
				status === "missing"
					? `  ${ployHandlerRouteHint()}`
					: "  Next.js dev server did not become reachable; cron triggers are not running",
			);
		});
	}

	// Handle process lifecycle
	const cleanup = async () => {
		console.log("\nShutting down...");
		nextProcess.kill("SIGTERM");
		await dashboard.close();
		process.exit(0);
	};

	process.on("SIGINT", cleanup);
	process.on("SIGTERM", cleanup);

	nextProcess.on("exit", async (code) => {
		await dashboard.close();
		process.exit(code ?? 0);
	});
}

async function startCloudflareViteDev(options: {
	port?: number;
	host?: string;
	config?: string;
	verbose: boolean;
	dashboardPort?: number;
}): Promise<void> {
	const projectDir = process.cwd();
	const vitePort = options.port ?? 3000;
	const dashboardPort = options.dashboardPort ?? vitePort + 1000;

	const { startDevDashboard } = await import("@meetploy/emulator");
	const dashboard = await startDevDashboard({
		configPath: options.config,
		port: dashboardPort,
		verbose: options.verbose,
	});

	console.log(
		`\n  Ploy Dashboard: http://${options.host ?? "localhost"}:${dashboard.port}`,
	);
	console.log("  Starting Cloudflare Vite dev server...");
	console.log("  Vite integration docs: https://docs.meetploy.com/vite");

	const { child: viteProcess, cleanup: viteCleanup } =
		await startCloudflareViteDevHelper({
			projectDir,
			port: vitePort,
			host: options.host,
			dashboardUrl: `http://localhost:${dashboard.port}`,
			configPath: options.config,
		});

	const cleanup = async () => {
		console.log("\nShutting down...");
		viteProcess.kill("SIGTERM");
		await viteCleanup();
		await dashboard.close();
		process.exit(0);
	};

	process.on("SIGINT", cleanup);
	process.on("SIGTERM", cleanup);

	viteProcess.on("error", async () => {
		await viteCleanup();
		await dashboard.close();
	});

	viteProcess.on("exit", async (code) => {
		await viteCleanup();
		await dashboard.close();
		process.exit(code ?? 0);
	});
}

/**
 * Checks if @meetploy/agent-sdk is listed in package.json dependencies.
 */
function hasAgentSDKInPackageJson(projectDir: string): boolean {
	const pkgPath = join(projectDir, "package.json");
	if (!existsSync(pkgPath)) {
		return false;
	}
	try {
		const pkg = JSON.parse(readFileSync(pkgPath, "utf-8")) as Record<
			string,
			unknown
		>;
		const deps = (pkg.dependencies ?? {}) as Record<string, string>;
		const devDeps = (pkg.devDependencies ?? {}) as Record<string, string>;
		return "@meetploy/agent-sdk" in deps || "@meetploy/agent-sdk" in devDeps;
	} catch {
		return false;
	}
}

export async function devCommand(options: DevCommandOptions): Promise<void> {
	const cwd = process.cwd();

	const { findPloyRoot, PLOY_CONFIG_ENV } = await import("@meetploy/tools/cli");
	const ploy = findPloyRoot(cwd);

	// An explicit `-c` selects one config, so don't fan out into workspace mode.
	if (ploy.kind === "workspace" && !options.config) {
		// Each workspace project reads its own ploy.yaml.
		Reflect.deleteProperty(process.env, PLOY_CONFIG_ENV);
		const { startWorkspaceDev } = await import("../workspace-dev.js");
		await startWorkspaceDev({
			workspaceRoot: ploy.root,
			host: options.host,
			dashboardPort: options.dashboardPort,
			verbose: options.verbose ?? false,
			watch: options.watch,
			only: options.project,
		});
		return;
	}

	// When findPloyRoot resolved a project at an ancestor (e.g., the user
	// ran `ploy dev` from a subdirectory), anchor everything to that
	// ancestor so the config, .ploy/ data dir, and bundler resolve
	// against the actual project root.
	let projectDir = ploy.kind === "project" ? ploy.root : cwd;

	// Per-project `dev: { port, host }` in ploy.yaml provides defaults
	// when CLI flags aren't supplied. Applies to all dev modes
	// (nextjs, cloudflare-vite, static, worker).
	const { readLocalPloyConfigFile } = await import("@meetploy/tools/cli");
	let perProjectConfig: PloyConfig | undefined;
	try {
		const loaded = await readLocalPloyConfigFile(projectDir, options.config);
		perProjectConfig = loaded?.config;
		// A config that `extends` another one runs from its app directory
		// (by default the directory of the config it extends); one picked out
		// of a workspace with `-c` runs from its own directory.
		const runDir =
			loaded && loaded.chain.length > 1
				? loaded.absoluteAppDir
				: loaded && ploy.kind === "workspace"
					? loaded.absoluteConfigDir
					: projectDir;
		// Static previews validate their base against the original checkout before
		// following any path from the config. Do not chdir into it first.
		if (
			loaded?.config.kind !== "static" &&
			runDir !== projectDir &&
			existsSync(runDir)
		) {
			options.config = relative(
				runDir,
				resolve(projectDir, options.config ?? "ploy.yaml"),
			);
			projectDir = runDir;
		}
	} catch {
		// The emulator re-reads the config and surfaces a real error itself.
	}

	if (projectDir !== cwd) {
		process.chdir(projectDir);
	}

	// Child processes (vite, next) read the config through the Ploy plugins;
	// point them at the selected file rather than the app directory's one.
	if (options.config) {
		process.env[PLOY_CONFIG_ENV] = resolve(projectDir, options.config);
	}

	// Warn if @meetploy/agent-sdk is installed but agentSDK: true is not set in ploy.yaml
	if (hasAgentSDKInPackageJson(projectDir) && !perProjectConfig?.agentSDK) {
		console.warn(
			"\x1b[33m" +
				"WARN: @meetploy/agent-sdk is installed but agentSDK: true is not set in ploy.yaml.\n" +
				"      Add `agentSDK: true` to your ploy.yaml or run `pnpm ploy types` to automatically fix it." +
				"\x1b[0m",
		);
	}

	const [agentFiles] = await ensureAgentRulesForProjects([
		{ projectDir, enabled: perProjectConfig?.agentRules },
	]);
	if (agentFiles) {
		const generated = getChangedAgentFiles(agentFiles);
		if (generated.length > 0) {
			console.log(
				`Generated ${generated.join(" and ")} for AI agents. Set \`agentRules: false\` in ploy.yaml to disable.`,
			);
		}
	}

	const perProjectDev = perProjectConfig?.dev;

	// A static export may still have the framework config used to build it.
	const isStatic = perProjectConfig?.kind === "static";
	if (!isStatic && (await isNextJsProject(projectDir, options.config))) {
		// Run next dev with dashboard
		await startNextJsDev({
			port: options.port ?? perProjectDev?.port,
			host: options.host ?? perProjectDev?.host,
			config: options.config,
			verbose: options.verbose ?? false,
			dashboardPort: options.dashboardPort,
		});
		return;
	}

	if (!isStatic && isCloudflareViteProject(projectDir)) {
		await startCloudflareViteDev({
			port: options.port ?? perProjectDev?.port,
			host: options.host ?? perProjectDev?.host,
			config: options.config,
			verbose: options.verbose ?? false,
			dashboardPort: options.dashboardPort,
		});
		return;
	}

	const { startEmulator } = await import("@meetploy/emulator");
	await startEmulator({
		port: options.port ?? perProjectDev?.port,
		host: options.host ?? perProjectDev?.host,
		configPath:
			options.config ?? (isStatic ? process.env[PLOY_CONFIG_ENV] : undefined),
		watch: options.watch,
		verbose: options.verbose,
		dashboardPort: options.dashboardPort,
	});
}

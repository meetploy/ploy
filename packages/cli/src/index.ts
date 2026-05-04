#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
// Release 2026-05
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { apiCommand, parseApiArgs } from "./commands/api/index.js";
import { authCommand, parseAuthArgs } from "./commands/auth/index.js";
import { buildCommand, parseBuildArgs } from "./commands/build.js";
import { typesCommand, parseTypesArgs } from "./commands/types.js";

const args = process.argv.slice(2);
const command = args[0];

if (!command) {
	console.error("Usage: ploy <command>");
	console.error("\nAvailable commands:");
	console.error("  api     Interact with the Ploy API");
	console.error("  auth    Manage authentication (login, logout)");
	console.error("  build   Build your Ploy project");
	console.error("  dev     Start development server");
	console.error("  vite    Run Cloudflare Vite with ploy.yaml config");
	console.error("  types   Generate TypeScript types from ploy.yaml");
	process.exit(1);
}

function parseDevArgs(args: string[]): {
	port?: number;
	host?: string;
	config?: string;
	watch: boolean;
	verbose: boolean;
	dashboardPort?: number;
	project?: string[];
} {
	const options = {
		port: undefined as number | undefined,
		host: undefined as string | undefined,
		config: undefined as string | undefined,
		watch: true,
		verbose: false,
		dashboardPort: undefined as number | undefined,
		project: undefined as string[] | undefined,
	};

	for (let i = 0; i < args.length; i++) {
		const arg = args[i];

		if (arg === "-p" || arg === "--port") {
			const value = args[++i];
			if (value) {
				options.port = parseInt(value, 10);
			}
		} else if (arg === "-h" || arg === "--host") {
			options.host = args[++i];
		} else if (arg === "-c" || arg === "--config") {
			options.config = args[++i];
		} else if (arg === "--no-watch") {
			options.watch = false;
		} else if (arg === "-v" || arg === "--verbose") {
			options.verbose = true;
		} else if (arg === "--dashboard-port") {
			const value = args[++i];
			if (value) {
				options.dashboardPort = parseInt(value, 10);
			}
		} else if (arg === "--project" || arg.startsWith("--project=")) {
			const value =
				arg === "--project" ? args[++i] : arg.slice("--project=".length);
			if (value) {
				options.project = value
					.split(",")
					.map((s) => s.trim())
					.filter(Boolean);
			}
		}
	}

	return options;
}

function parseViteArgs(args: string[]): {
	config?: string;
	viteArgs: string[];
} {
	const options = {
		config: undefined as string | undefined,
		viteArgs: [] as string[],
	};

	for (let i = 0; i < args.length; i++) {
		const arg = args[i];

		if (arg === "--") {
			options.viteArgs.push(...args.slice(i + 1));
			break;
		}

		if (arg === "--ploy-config") {
			const value = args[i + 1];
			if (!value || value.startsWith("-")) {
				console.error(`Error: ${arg} requires a path argument`);
				process.exit(1);
			}
			options.config = value;
			i++;
			continue;
		}

		options.viteArgs.push(arg);
	}

	return options;
}

function hasPackageDependency(
	projectDir: string,
	packageName: string,
): boolean {
	const packageJsonPath = join(projectDir, "package.json");
	if (!existsSync(packageJsonPath)) {
		return false;
	}

	try {
		const packageJson = JSON.parse(
			readFileSync(packageJsonPath, "utf-8"),
		) as Record<string, unknown>;
		const deps = {
			...((packageJson.dependencies ?? {}) as Record<string, string>),
			...((packageJson.devDependencies ?? {}) as Record<string, string>),
		};
		return packageName in deps;
	} catch {
		return false;
	}
}

function hasPackageDependencyInAncestors(
	projectDir: string,
	packageName: string,
): boolean {
	let currentDir = projectDir;

	while (true) {
		if (hasPackageDependency(currentDir, packageName)) {
			return true;
		}

		const parentDir = dirname(currentDir);
		if (parentDir === currentDir) {
			return false;
		}

		currentDir = parentDir;
	}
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

async function isCloudflareViteProject(projectDir: string): Promise<boolean> {
	const viteConfigFiles = [
		"vite.config.ts",
		"vite.config.mts",
		"vite.config.js",
		"vite.config.mjs",
	];

	const hasViteConfig = viteConfigFiles.some((file) =>
		existsSync(join(projectDir, file)),
	);
	if (!hasViteConfig) {
		return false;
	}

	const packageJsonPath = join(projectDir, "package.json");
	if (!existsSync(packageJsonPath)) {
		return false;
	}

	try {
		return hasPackageDependencyInAncestors(
			projectDir,
			"@cloudflare/vite-plugin",
		);
	} catch {
		return false;
	}
}

/**
 * Find the next binary in node_modules/.bin
 */
function findNextBinary(projectDir: string): string {
	const possiblePaths = [
		join(projectDir, "node_modules", ".bin", "next"),
		"npx next",
	];

	for (const p of possiblePaths) {
		if (p.includes("npx") || existsSync(p)) {
			return p;
		}
	}

	return "npx next";
}

function findViteBinary(projectDir: string): string {
	const possiblePaths = [
		join(projectDir, "node_modules", ".bin", "vite"),
		"npx vite",
	];

	for (const p of possiblePaths) {
		if (p.includes("npx") || existsSync(p)) {
			return p;
		}
	}

	return "npx vite";
}

interface TemporaryDirectoryHandle {
	path: string;
	cleanup: () => Promise<void>;
}

async function createTemporaryDirectory(
	prefix: string,
): Promise<TemporaryDirectoryHandle> {
	const path = await mkdtemp(join(tmpdir(), prefix));

	return {
		path,
		cleanup: async () => {
			await rm(path, {
				force: true,
				recursive: true,
			});
		},
	};
}

async function runCloudflareViteCommand(options: {
	config?: string;
	mode: "build" | "dev";
	viteArgs: string[];
}): Promise<void> {
	const projectDir = process.cwd();
	const {
		readPloyConfigSync,
		validatePloyConfig,
		resolveAgentSDKBindings,
		ensureTemporaryWranglerConfig,
	} = await import("@meetploy/tools/cli");
	const rawConfig = readPloyConfigSync(projectDir, options.config);
	validatePloyConfig(rawConfig, options.config ?? "ploy.yaml");
	const config = resolveAgentSDKBindings(rawConfig);
	const temporaryWranglerConfig = await ensureTemporaryWranglerConfig(
		projectDir,
		config,
		{
			name: basename(projectDir),
		},
	);
	const temporaryRegistryDir = await createTemporaryDirectory(
		`ploy-miniflare-${basename(projectDir)}-${options.mode}-`,
	);
	const childEnv = {
		...process.env,
		MINIFLARE_REGISTRY_PATH: temporaryRegistryDir.path,
		WRANGLER_REGISTRY_PATH: temporaryRegistryDir.path,
	};
	const viteBin = findViteBinary(projectDir);
	const viteProcess = viteBin.includes("npx")
		? spawn("npx", ["vite", options.mode, ...options.viteArgs], {
				cwd: projectDir,
				env: childEnv,
				stdio: "inherit",
				shell: true,
			})
		: spawn(viteBin, [options.mode, ...options.viteArgs], {
				cwd: projectDir,
				env: childEnv,
				stdio: "inherit",
				shell: true,
			});

	const cleanup = async (exitCode?: number) => {
		await temporaryWranglerConfig.cleanup();
		await temporaryRegistryDir.cleanup();
		if (exitCode !== undefined) {
			process.exit(exitCode);
		}
	};

	process.on("SIGINT", async () => {
		viteProcess.kill("SIGTERM");
		await cleanup(0);
	});

	process.on("SIGTERM", async () => {
		viteProcess.kill("SIGTERM");
		await cleanup(0);
	});

	viteProcess.on("error", async () => {
		await cleanup(1);
	});

	viteProcess.on("exit", async (code) => {
		await cleanup(code ?? 0);
	});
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

	// Start the dashboard/mock server
	const { startDevDashboard } = await import("@meetploy/emulator");
	const dashboard = await startDevDashboard({
		configPath: options.config,
		port: dashboardPort,
		verbose: options.verbose,
	});

	console.log(
		`\n  Ploy Dashboard: http://${options.host ?? "localhost"}:${dashboard.port}`,
	);

	// Start next dev
	const nextBin = findNextBinary(projectDir);
	const nextArgs = ["dev", "-p", String(nextPort)];

	if (options.host) {
		nextArgs.push("-H", options.host);
	}

	console.log(`  Starting Next.js dev server...`);

	// Suppress ExperimentalWarning in the child Next.js process (node:sqlite)
	const suppressWarning = "--disable-warning=ExperimentalWarning";
	const nodeOptions = process.env.NODE_OPTIONS
		? `${process.env.NODE_OPTIONS} ${suppressWarning}`
		: suppressWarning;

	const childEnv = {
		...process.env,
		NODE_OPTIONS: nodeOptions,
		// Set environment variable so initPloyForDev knows the mock server URL
		PLOY_MOCK_SERVER_URL: `http://localhost:${dashboard.port}`,
		// Set PORT so initPloyForDev can construct the correct handler URL
		PORT: String(nextPort),
	};

	let nextProcess: ChildProcess;

	if (nextBin.includes("npx")) {
		nextProcess = spawn("npx", ["next", ...nextArgs], {
			cwd: projectDir,
			stdio: "inherit",
			shell: true,
			env: childEnv,
		});
	} else {
		nextProcess = spawn(nextBin, nextArgs, {
			cwd: projectDir,
			stdio: "inherit",
			shell: true,
			env: childEnv,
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
	const {
		readPloyConfigSync,
		validatePloyConfig,
		resolveAgentSDKBindings,
		ensureTemporaryWranglerConfig,
	} = await import("@meetploy/tools/cli");
	const rawConfig = readPloyConfigSync(projectDir, options.config);
	validatePloyConfig(rawConfig, options.config ?? "ploy.yaml");
	const config = resolveAgentSDKBindings(rawConfig);

	const { startDevDashboard } = await import("@meetploy/emulator");
	const dashboard = await startDevDashboard({
		configPath: options.config,
		port: dashboardPort,
		verbose: options.verbose,
	});
	const temporaryWranglerConfig = await ensureTemporaryWranglerConfig(
		projectDir,
		config,
		{
			name: basename(projectDir),
		},
	);
	const temporaryRegistryDir = await createTemporaryDirectory(
		`ploy-miniflare-${basename(projectDir)}-dev-`,
	);

	console.log(
		`\n  Ploy Dashboard: http://${options.host ?? "localhost"}:${dashboard.port}`,
	);
	console.log("  Starting Cloudflare Vite dev server...");

	const viteBin = findViteBinary(projectDir);
	const viteArgs = ["--port", String(vitePort), "--strictPort"];

	if (options.host) {
		viteArgs.push("--host", options.host);
	}

	const childEnv = {
		...process.env,
		MINIFLARE_REGISTRY_PATH: temporaryRegistryDir.path,
		PLOY_MOCK_SERVER_URL: `http://localhost:${dashboard.port}`,
		PLOY_DASHBOARD_URL: `http://localhost:${dashboard.port}`,
		PORT: String(vitePort),
		WRANGLER_REGISTRY_PATH: temporaryRegistryDir.path,
	};

	let viteProcess: ChildProcess;

	if (viteBin.includes("npx")) {
		viteProcess = spawn("npx", ["vite", ...viteArgs], {
			cwd: projectDir,
			stdio: "inherit",
			shell: true,
			env: childEnv,
		});
	} else {
		viteProcess = spawn(viteBin, viteArgs, {
			cwd: projectDir,
			stdio: "inherit",
			shell: true,
			env: childEnv,
		});
	}

	const cleanup = async () => {
		console.log("\nShutting down...");
		viteProcess.kill("SIGTERM");
		await temporaryWranglerConfig.cleanup();
		await temporaryRegistryDir.cleanup();
		await dashboard.close();
		process.exit(0);
	};

	process.on("SIGINT", cleanup);
	process.on("SIGTERM", cleanup);

	viteProcess.on("error", async () => {
		await temporaryWranglerConfig.cleanup();
		await temporaryRegistryDir.cleanup();
		await dashboard.close();
	});

	viteProcess.on("exit", async (code) => {
		await temporaryWranglerConfig.cleanup();
		await temporaryRegistryDir.cleanup();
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

/**
 * Checks if agentSDK: true is set in ploy.yaml.
 */
function hasAgentSDKInConfig(projectDir: string, configPath?: string): boolean {
	const configFile = configPath ?? "ploy.yaml";
	const fullPath = join(projectDir, configFile);
	if (!existsSync(fullPath)) {
		return false;
	}
	try {
		const content = readFileSync(fullPath, "utf-8");
		// Simple check — look for agentSDK: true in the raw YAML text.
		// This avoids importing the yaml parser at the top-level.
		return /^agentSDK:\s*true$/m.test(content);
	} catch {
		return false;
	}
}

async function main(): Promise<void> {
	if (command === "dev") {
		const options = parseDevArgs(args.slice(1));
		const cwd = process.cwd();

		const { findPloyRoot } = await import("@meetploy/tools/cli");
		const ploy = findPloyRoot(cwd);

		if (ploy.kind === "workspace") {
			const { startWorkspaceDev } = await import("./workspace-dev.js");
			await startWorkspaceDev({
				workspaceRoot: ploy.root,
				host: options.host,
				dashboardPort: options.dashboardPort,
				verbose: options.verbose,
				watch: options.watch,
				only: options.project,
			});
			return;
		}

		// When findPloyRoot resolved a project at an ancestor (e.g., the user
		// ran `ploy dev` from a subdirectory), anchor everything to that
		// ancestor so the config, .ploy/ data dir, and bundler resolve
		// against the actual project root.
		const projectDir = ploy.kind === "project" ? ploy.root : cwd;
		if (projectDir !== cwd) {
			process.chdir(projectDir);
		}

		// Warn if @meetploy/agent-sdk is installed but agentSDK: true is not set in ploy.yaml
		if (hasAgentSDKInPackageJson(projectDir)) {
			if (!hasAgentSDKInConfig(projectDir, options.config)) {
				console.warn(
					"\x1b[33m" +
						"WARN: @meetploy/agent-sdk is installed but agentSDK: true is not set in ploy.yaml.\n" +
						"      Add `agentSDK: true` to your ploy.yaml or run `pnpm ploy types` to automatically fix it." +
						"\x1b[0m",
				);
			}
		}

		// Check if this is a Next.js project
		const isNextJs = await isNextJsProject(projectDir, options.config);
		const isCloudflareVite = await isCloudflareViteProject(projectDir);

		if (isNextJs) {
			// Run next dev with dashboard
			await startNextJsDev({
				port: options.port,
				host: options.host,
				config: options.config,
				verbose: options.verbose,
				dashboardPort: options.dashboardPort,
			});
			return;
		}

		if (isCloudflareVite) {
			await startCloudflareViteDev({
				port: options.port,
				host: options.host,
				config: options.config,
				verbose: options.verbose,
				dashboardPort: options.dashboardPort,
			});
			return;
		}

		// Run the standard emulator for worker projects.
		// Per-project `dev: { port, host }` in ploy.yaml provides defaults
		// when CLI flags aren't supplied.
		const { readPloyConfig } = await import("@meetploy/tools/cli");
		let perProjectDev: { port?: number; host?: string } | undefined;
		try {
			const cfg = await readPloyConfig(projectDir, options.config);
			perProjectDev = cfg?.dev;
		} catch {
			// readPloyConfig already logs/handles errors at call sites; the
			// emulator will surface a real error itself.
		}
		const { startEmulator } = await import("@meetploy/emulator");
		await startEmulator({
			port: options.port ?? perProjectDev?.port,
			host: options.host ?? perProjectDev?.host,
			configPath: options.config,
			watch: options.watch,
			verbose: options.verbose,
			dashboardPort: options.dashboardPort,
		});
		return;
	}

	if (command === "types") {
		const options = parseTypesArgs(args.slice(1));
		await typesCommand(options);
		return;
	}

	if (command === "build") {
		const options = parseBuildArgs(args.slice(1));
		await buildCommand(options);
		return;
	}

	if (command === "api") {
		const options = parseApiArgs(args.slice(1));
		await apiCommand(options);
		return;
	}

	if (command === "auth") {
		const options = parseAuthArgs(args.slice(1));
		await authCommand(options);
		return;
	}

	if (command === "vite") {
		const viteCommand = args[1];

		if (viteCommand !== "build" && viteCommand !== "dev") {
			console.error("Usage: ploy vite <build|dev> [options]");
			process.exit(1);
		}

		const options = parseViteArgs(args.slice(2));
		await runCloudflareViteCommand({
			config: options.config,
			mode: viteCommand,
			viteArgs: options.viteArgs,
		});
		return;
	}

	console.error(`Unknown command: ${command}`);
	console.error("\nAvailable commands:");
	console.error("  api     Interact with the Ploy API");
	console.error("  auth    Manage authentication (login, logout)");
	console.error("  build   Build your Ploy project");
	console.error("  dev     Start development server");
	console.error("  vite    Run Cloudflare Vite with ploy.yaml config");
	console.error("  types   Generate TypeScript types from ploy.yaml");
	process.exit(1);
}

void main().catch((error: unknown) => {
	console.error(error);
	process.exit(1);
});

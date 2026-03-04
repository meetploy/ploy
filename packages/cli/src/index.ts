#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
// Release 2025-02
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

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
} {
	const options = {
		port: undefined as number | undefined,
		host: undefined as string | undefined,
		config: undefined as string | undefined,
		watch: true,
		verbose: false,
		dashboardPort: undefined as number | undefined,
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
		}
	}

	return options;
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

	// Start the dashboard/mock server with workerUrl so workflow executions
	// and queue messages are dispatched to the Next.js handler route
	const handlerUrl = `http://localhost:${nextPort}/ploy-handler`;
	const { startDevDashboard } = await import("@meetploy/emulator");
	const dashboard = await startDevDashboard({
		configPath: options.config,
		port: dashboardPort,
		verbose: options.verbose,
		workerUrl: handlerUrl,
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

if (command === "dev") {
	const options = parseDevArgs(args.slice(1));
	const projectDir = process.cwd();

	// Check if this is a Next.js project
	const isNextJs = await isNextJsProject(projectDir, options.config);

	if (isNextJs) {
		// Run next dev with dashboard
		await startNextJsDev({
			port: options.port,
			host: options.host,
			config: options.config,
			verbose: options.verbose,
			dashboardPort: options.dashboardPort,
		});
	} else {
		// Run the standard emulator for worker projects
		const { startEmulator } = await import("@meetploy/emulator");
		await startEmulator({
			port: options.port,
			host: options.host,
			configPath: options.config,
			watch: options.watch,
			verbose: options.verbose,
			dashboardPort: options.dashboardPort,
		});
	}
} else if (command === "types") {
	const options = parseTypesArgs(args.slice(1));
	await typesCommand(options);
} else if (command === "build") {
	const options = parseBuildArgs(args.slice(1));
	await buildCommand(options);
} else if (command === "api") {
	const options = parseApiArgs(args.slice(1));
	await apiCommand(options);
} else if (command === "auth") {
	const options = parseAuthArgs(args.slice(1));
	await authCommand(options);
} else {
	console.error(`Unknown command: ${command}`);
	console.error("\nAvailable commands:");
	console.error("  api     Interact with the Ploy API");
	console.error("  auth    Manage authentication (login, logout)");
	console.error("  build   Build your Ploy project");
	console.error("  dev     Start development server");
	console.error("  types   Generate TypeScript types from ploy.yaml");

	process.exit(1);
}

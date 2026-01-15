#!/usr/bin/env node

import { buildCommand, parseBuildArgs } from "./commands/build.js";
import { typesCommand, parseTypesArgs } from "./commands/types.js";

const args = process.argv.slice(2);
const command = args[0];

if (!command) {
	console.error("Usage: ploy <command>");
	console.error("\nAvailable commands:");
	console.error("  build  Build your Ploy project");
	console.error("  dev    Start development server");
	console.error("  types  Generate TypeScript types from ploy.yaml");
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

if (command === "dev") {
	const options = parseDevArgs(args.slice(1));

	const { startEmulator } = await import("@meetploy/emulator");
	await startEmulator({
		port: options.port,
		host: options.host,
		configPath: options.config,
		watch: options.watch,
		verbose: options.verbose,
		dashboardPort: options.dashboardPort,
	});
} else if (command === "types") {
	const options = parseTypesArgs(args.slice(1));
	await typesCommand(options);
} else if (command === "build") {
	const options = parseBuildArgs(args.slice(1));
	await buildCommand(options);
} else {
	console.error(`Unknown command: ${command}`);
	console.error("\nAvailable commands:");
	console.error("  build  Build your Ploy project");
	console.error("  dev    Start development server");
	console.error("  types  Generate TypeScript types from ploy.yaml");

	process.exit(1);
}

#!/usr/bin/env node

import { spawn } from "node:child_process";

import { typesCommand, parseTypesArgs } from "./commands/types.js";

const args = process.argv.slice(2);
const command = args[0];

if (!command) {
	console.error("Usage: ploy <command>");
	console.error("\nAvailable commands:");
	console.error("  dev    Start development server");
	console.error("  types  Generate TypeScript types from ploy.yaml");
	process.exit(1);
}

if (command === "dev") {
	const wranglerArgs = ["dev", ...args.slice(1)];
	const wrangler = spawn("wrangler", wranglerArgs, {
		stdio: "inherit",
		shell: true,
	});

	wrangler.on("exit", (code) => {
		process.exit(code ?? 0);
	});
} else if (command === "types") {
	const options = parseTypesArgs(args.slice(1));
	typesCommand(options);
} else {
	console.error(`Unknown command: ${command}`);
	console.error("\nAvailable commands:");
	console.error("  dev    Start development server using wrangler");
	console.error("  types  Generate TypeScript types from ploy.yaml");

	process.exit(1);
}

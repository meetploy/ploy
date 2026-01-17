/**
 * Auth Command - Authentication management
 *
 * Usage: ploy auth <subcommand>
 *
 * Subcommands:
 *   login   Authenticate with Ploy via browser
 *   logout  Clear stored credentials
 */

import { loginCommand, parseLoginArgs } from "./login.js";
import { logoutCommand, parseLogoutArgs } from "./logout.js";

export interface AuthCommandOptions {
	subcommand?: string;
	subArgs: string[];
}

export function printAuthHelp() {
	console.log("Usage: ploy auth <subcommand> [options]");
	console.log("");
	console.log("Manage authentication with Ploy");
	console.log("");
	console.log("Subcommands:");
	console.log("  login   Authenticate with Ploy via browser");
	console.log("  logout  Clear stored credentials");
	console.log("");
	console.log("Options:");
	console.log("  -h, --help  Show this help message");
	console.log("");
	console.log("Examples:");
	console.log("  ploy auth login");
	console.log("  ploy auth logout");
	console.log("");
	console.log(
		"Run 'ploy auth <subcommand> --help' for subcommand-specific help",
	);
}

export function parseAuthArgs(args: string[]): AuthCommandOptions {
	const options: AuthCommandOptions = {
		subArgs: [],
	};

	if (args.length === 0 || args[0] === "-h" || args[0] === "--help") {
		printAuthHelp();
		process.exit(0);
	}

	options.subcommand = args[0];
	options.subArgs = args.slice(1);

	return options;
}

export async function authCommand(options: AuthCommandOptions): Promise<void> {
	const { subcommand, subArgs } = options;

	if (!subcommand) {
		printAuthHelp();
		process.exit(1);
	}

	switch (subcommand) {
		case "login": {
			const loginOptions = parseLoginArgs(subArgs);
			await loginCommand(loginOptions);
			break;
		}

		case "logout": {
			parseLogoutArgs(subArgs);
			await logoutCommand();
			break;
		}

		case "-h":
		case "--help":
			printAuthHelp();
			process.exit(0);
			break;

		default:
			console.error(`Unknown subcommand: ${subcommand}`);
			console.error("");
			console.error("Available subcommands:");
			console.error("  login   Authenticate with Ploy");
			console.error("  logout  Clear stored credentials");
			console.error("");
			console.error("Run 'ploy auth --help' for more information");
			process.exit(1);
	}
}

/**
 * Logout Command
 *
 * Clears stored authentication credentials from ~/.ploy/config.json
 */

import { clearAuthToken, getConfigFile, readConfig } from "@/lib/config.js";

export function printLogoutHelp() {
	console.log("Usage: ploy logout [options]");
	console.log("");
	console.log("Log out from the Ploy API");
	console.log("");
	console.log("Options:");
	console.log("  -h, --help  Show this help message");
	console.log("");
	console.log(
		"This command removes stored credentials from ~/.ploy/config.json",
	);
}

export function parseLogoutArgs(args: string[]): void {
	for (const arg of args) {
		if (arg === "-h" || arg === "--help") {
			printLogoutHelp();
			process.exit(0);
		}
	}
}

export async function logoutCommand(): Promise<void> {
	const config = await readConfig();

	if (!config.auth?.accessToken) {
		console.log("You are not logged in.");
		process.exit(0);
	}

	await clearAuthToken();

	console.log("Logged out successfully.");
	console.log("");
	console.log(`Credentials removed from: ${getConfigFile()}`);

	process.exit(0);
}

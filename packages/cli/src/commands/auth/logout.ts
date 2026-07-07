/**
 * Logout Command
 *
 * Clears stored authentication credentials from ~/.ploy/config.json
 */

import { clearAuthToken, getConfigFile, readConfig } from "@/lib/config.js";

export async function logoutCommand(): Promise<void> {
	const config = await readConfig();

	if (!config.auth?.accessToken) {
		console.log("You are not logged in.");
		return;
	}

	await clearAuthToken();

	console.log("Logged out successfully.");
	console.log("");
	console.log(`Credentials removed from: ${getConfigFile()}`);
}

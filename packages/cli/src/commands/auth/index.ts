/**
 * Auth Command - Authentication management
 */

import { Command } from "commander";

import { loginCommand } from "./login.js";
import { logoutCommand } from "./logout.js";
import { whoamiCommand } from "./whoami.js";

export function createAuthCommand(): Command {
	const auth = new Command("auth").description(
		"Manage authentication with Ploy",
	);

	auth
		.command("login")
		.description("Authenticate with Ploy via browser")
		.option(
			"--api-url <url>",
			"API base URL (default: https://api.meetploy.com)",
		)
		.addHelpText(
			"after",
			[
				"",
				"This command will:",
				"  1. Open your browser to authenticate",
				"  2. Store the access token in ~/.ploy/config.json",
				"",
				"Environment Variables:",
				"  PLOY_API_URL     API base URL (alternative to --api-url)",
			].join("\n"),
		)
		.action(async (options: { apiUrl?: string }) => {
			await loginCommand(options);
		});

	auth
		.command("logout")
		.description("Clear stored credentials")
		.addHelpText(
			"after",
			"\nThis command removes stored credentials from ~/.ploy/config.json",
		)
		.action(async () => {
			await logoutCommand();
		});

	auth
		.command("whoami")
		.description(
			"Show verified canonical issuer and subject without credentials or profile data",
		)
		.option("--json", "Output safe identity metadata as JSON")
		.action(async (options: { json?: boolean }) => {
			await whoamiCommand(options);
		});

	return auth;
}

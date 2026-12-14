/**
 * API Command - Main entry point for API subcommands
 */

import { Command } from "commander";

import { createAiCommand } from "./ai.js";
import { createAnalyticsCommand } from "./analytics.js";
import { createAuthCommand } from "./auth.js";
import { createCacheCommand } from "./cache.js";
import { createDbCommand } from "./db.js";
import { createDeploymentCommand } from "./deployment.js";
import { createEmailCommand } from "./email.js";
import { createLogsCommand } from "./logs.js";
import { createNativeOauthCommand } from "./native-oauth.js";
import { createOrgCommand } from "./org.js";
import { createPrivateProfileCommand } from "./private-profile.js";
import { createProjectCommand } from "./project.js";
import { registerRepositoryBrokerCommands } from "./repository-broker.js";
import { createRepositoryCommand } from "./repository.js";

export function createApiCommand(): Command {
	const command = new Command("api")
		.description("Interact with the Ploy API from the command line")
		.addCommand(createOrgCommand())
		.addCommand(createProjectCommand())
		.addCommand(createRepositoryCommand())
		.addCommand(createDeploymentCommand())
		.addCommand(createLogsCommand())
		.addCommand(createDbCommand())
		.addCommand(createCacheCommand())
		.addCommand(createEmailCommand())
		.addCommand(createAuthCommand())
		.addCommand(createAiCommand())
		.addCommand(createAnalyticsCommand())
		.addCommand(createNativeOauthCommand())
		.addCommand(createPrivateProfileCommand())
		.addHelpText(
			"after",
			[
				"",
				"Finding IDs:",
				"  Most commands need a project ID. Run 'ploy api project list' to",
				"  discover project IDs, or 'ploy api org list' for organization IDs.",
				"  Add --json to any list command for machine-readable output.",
				"",
				"Authentication:",
				"  Run 'ploy auth login' to authenticate via browser (recommended)",
				"",
				"  Or set environment variables:",
				"    PLOY_API_TOKEN  Your Ploy API token",
				"    PLOY_API_URL    API base URL (default: https://api.meetploy.com)",
			].join("\n"),
		);
	registerRepositoryBrokerCommands(command);
	return command;
}

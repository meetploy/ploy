/**
 * API Command - Main entry point for API subcommands
 *
 * Usage: ploy api <subcommand> [options]
 *
 * Subcommands:
 *   deployment retry <id>     Retry a failed deployment
 *   deployment logs <id>      View deployment build logs
 *   deployment view <id>      View deployment details
 *   deployment list           List deployments (all projects or --project)
 *   logs <projectId>          View runtime/request/build logs for a project
 *   db tables [database]      List database tables
 *   db analytics [database]   View database analytics
 */

import { dbCommand, parseDbArgs } from "./db.js";
import { deploymentCommand, parseDeploymentArgs } from "./deployment.js";
import { logsCommand, parseLogsArgs } from "./logs.js";
import { orgCommand, parseOrgArgs } from "./org.js";
import { parseProjectArgs, projectCommand } from "./project.js";

export interface ApiCommandOptions {
	subcommand?: string;
	subArgs: string[];
}

export function printApiHelp() {
	console.log("Usage: ploy api <subcommand> [options]");
	console.log("");
	console.log("Interact with the Ploy API from the command line");
	console.log("");
	console.log("Subcommands:");
	console.log("  org         List organizations (with their IDs)");
	console.log("  project     Manage projects (list, environment variables)");
	console.log("  deployment  Manage deployments (retry, logs, view, list)");
	console.log(
		"  logs        View recent runtime/request/build logs for a project",
	);
	console.log("  db          Database operations (tables, analytics)");
	console.log("");
	console.log("Options:");
	console.log("  -h, --help  Show this help message");
	console.log("");
	console.log("Finding IDs:");
	console.log(
		"  Most commands need a project ID. Run 'ploy api project list' to",
	);
	console.log(
		"  discover project IDs, or 'ploy api org list' for organization IDs.",
	);
	console.log("  Add --json to any list command for machine-readable output.");
	console.log("");
	console.log("Authentication:");
	console.log(
		"  Run 'ploy auth login' to authenticate via browser (recommended)",
	);
	console.log("");
	console.log("  Or set environment variables:");
	console.log("    PLOY_API_TOKEN  Your Ploy API token");
	console.log(
		"    PLOY_API_URL    API base URL (default: https://api.meetploy.com)",
	);
	console.log("");
	console.log("Examples:");
	console.log("  ploy api org list");
	console.log("  ploy api project list");
	console.log("  ploy api project deploy proj123 main");
	console.log("  ploy api deployment retry abc123");
	console.log("  ploy api deployment logs abc123");
	console.log("  ploy api deployment list");
	console.log("  ploy api deployment view abc123 --branch main");
	console.log("  ploy api logs proj123 --since 5m");
	console.log("  ploy api logs proj123 --type request --since 1h");
	console.log("  ploy api db tables my-database");
	console.log("  ploy api db analytics my-database");
	console.log("  ploy api project env list proj123");
	console.log("  ploy api project env set proj123 API_KEY sk-123");
	console.log("");
	console.log(
		"Run 'ploy api <subcommand> --help' for subcommand-specific help",
	);
}

export function parseApiArgs(args: string[]): ApiCommandOptions {
	const options: ApiCommandOptions = {
		subArgs: [],
	};

	if (args.length === 0 || args[0] === "-h" || args[0] === "--help") {
		printApiHelp();
		process.exit(0);
	}

	options.subcommand = args[0];
	options.subArgs = args.slice(1);

	return options;
}

export async function apiCommand(options: ApiCommandOptions) {
	const { subcommand, subArgs } = options;

	if (!subcommand) {
		printApiHelp();
		process.exit(1);
	}

	switch (subcommand) {
		case "org":
		case "orgs":
		case "organization":
		case "organizations": {
			const orgOptions = parseOrgArgs(subArgs);
			await orgCommand(orgOptions);
			break;
		}

		case "deployment":
		case "deploy": {
			const deploymentOptions = parseDeploymentArgs(subArgs);
			await deploymentCommand(deploymentOptions);
			break;
		}

		case "db":
		case "database": {
			const dbOptions = parseDbArgs(subArgs);
			await dbCommand(dbOptions);
			break;
		}

		case "project":
		case "projects": {
			if (subArgs[0] === "logs") {
				const logsOptions = parseLogsArgs(subArgs.slice(1));
				await logsCommand(logsOptions);
				break;
			}
			const projectOptions = parseProjectArgs(subArgs);
			await projectCommand(projectOptions);
			break;
		}

		case "logs":
		case "log": {
			const logsOptions = parseLogsArgs(subArgs);
			await logsCommand(logsOptions);
			break;
		}

		case "-h":
		case "--help":
			printApiHelp();
			process.exit(0);
			break;

		default:
			console.error(`Unknown subcommand: ${subcommand}`);
			console.error("");
			console.error("Available subcommands:");
			console.error("  org         List organizations");
			console.error("  project     Manage projects");
			console.error("  deployment  Manage deployments");
			console.error("  logs        View project logs");
			console.error("  db          Database operations");
			console.error("");
			console.error("Run 'ploy api --help' for more information");
			process.exit(1);
	}
}

/**
 * Organization subcommand for API
 *
 * Actions:
 *   list   List organizations you belong to (with their IDs)
 */

import { ApiClientError, getApiClient } from "@/lib/api-client.js";

import type { paths } from "@/lib/api/v1.js";

type ListOrgsResponse =
	paths["/orgs"]["get"]["responses"]["200"]["content"]["application/json"];

export interface OrgCommandOptions {
	action?: string;
	json?: boolean;
}

export function printOrgHelp() {
	console.log("Usage: ploy api org <action> [options]");
	console.log("");
	console.log("Manage organizations via the Ploy API");
	console.log("");
	console.log("Actions:");
	console.log("  list   List organizations you belong to (with their IDs)");
	console.log("");
	console.log("Options:");
	console.log("  --json      Output as JSON (useful for scripts and agents)");
	console.log("  -h, --help  Show this help message");
	console.log("");
	console.log("Examples:");
	console.log("  ploy api org list");
	console.log("  ploy api org list --json");
	console.log("");
	console.log(
		"Use an organization ID with 'ploy api project list --org <id>'.",
	);
}

export function parseOrgArgs(args: string[]): OrgCommandOptions {
	const options: OrgCommandOptions = {};

	if (args.length === 0 || args[0] === "-h" || args[0] === "--help") {
		printOrgHelp();
		process.exit(0);
	}

	options.action = args[0];

	for (let i = 1; i < args.length; i++) {
		const arg = args[i];
		if (arg === "--json") {
			options.json = true;
		} else if (arg === "-h" || arg === "--help") {
			printOrgHelp();
			process.exit(0);
		}
	}

	return options;
}

export async function fetchOrganizations(): Promise<
	ListOrgsResponse["organizations"]
> {
	const client = await getApiClient();
	const { data, error, response } = (await client.GET("/orgs")) as {
		data?: ListOrgsResponse;
		error?: { message?: string };
		response: Response;
	};

	if (error || !data) {
		throw new ApiClientError(
			error?.message ?? "Failed to list organizations",
			response.status,
		);
	}

	return data.organizations;
}

async function listOrgs(options: OrgCommandOptions): Promise<void> {
	try {
		const organizations = await fetchOrganizations();

		if (options.json) {
			console.log(JSON.stringify(organizations, null, 2));
			return;
		}

		if (organizations.length === 0) {
			console.log("No organizations found.");
			return;
		}

		console.log("");
		console.log("Organizations");
		console.log("=============");
		console.log("");
		console.log(
			"ID".padEnd(24) + "NAME".padEnd(30) + "ROLE".padEnd(12) + "PLAN",
		);
		console.log("-".repeat(74));

		for (const org of organizations) {
			const id = org.id.padEnd(24);
			const name = org.name.substring(0, 28).padEnd(30);
			const role = org.userRole.padEnd(12);
			console.log(`${id}${name}${role}${org.plan}`);
		}
		console.log("");
	} catch (error) {
		if (error instanceof ApiClientError) {
			console.error(`Error: ${error.message}`);
		} else {
			throw error;
		}
		process.exit(1);
	}
}

export async function orgCommand(options: OrgCommandOptions): Promise<void> {
	const { action } = options;

	if (!action) {
		printOrgHelp();
		process.exit(1);
	}

	switch (action) {
		case "list":
		case "ls":
			await listOrgs(options);
			break;

		case "-h":
		case "--help":
			printOrgHelp();
			process.exit(0);
			break;

		default:
			console.error(`Unknown action: ${action}`);
			console.error("");
			console.error("Available actions: list");
			console.error("");
			console.error("Run 'ploy api org --help' for more information");
			process.exit(1);
	}
}

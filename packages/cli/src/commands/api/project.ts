/**
 * Project subcommand for API
 *
 * Actions:
 *   list                              List projects (with their IDs)
 *   logs <projectId>                  View recent logs (handled by 'ploy api logs')
 *   env list <projectId>              List environment variables
 *   env get <projectId> <key>         Show a single environment variable
 *   env set <projectId> <key> <value> Create or update an environment variable
 *   env rm <projectId> <key>          Delete an environment variable
 */

import { ApiClientError, getApiClient } from "@/lib/api-client.js";

import { fetchOrganizations } from "./org.js";

import type { paths } from "@/lib/api/v1.js";

type ListProjectsResponse =
	paths["/orgs/{id}/projects"]["get"]["responses"]["200"]["content"]["application/json"];
type ProjectListItem = ListProjectsResponse["projects"][number] & {
	organizationName?: string;
};
type ListEnvResponse =
	paths["/environment-variables/{projectId}"]["get"]["responses"]["200"]["content"]["application/json"];
type CreateEnvResponse =
	paths["/environment-variables/{projectId}"]["post"]["responses"]["201"]["content"]["application/json"];
type UpdateEnvResponse =
	paths["/environment-variables/{projectId}/{variableId}"]["patch"]["responses"]["200"]["content"]["application/json"];
type DeleteEnvResponse =
	paths["/environment-variables/{projectId}/{variableId}"]["delete"]["responses"]["200"]["content"]["application/json"];
type DeployResponse =
	paths["/projects/{id}/deploy"]["post"]["responses"]["201"]["content"]["application/json"];

export interface ProjectCommandOptions {
	action?: string;
	envAction?: string;
	projectId?: string;
	key?: string;
	value?: string;
	ref?: string;
	plaintext?: boolean;
	json?: boolean;
	org?: string;
	search?: string;
}

export function printProjectHelp() {
	console.log("Usage: ploy api project <action> [options]");
	console.log("");
	console.log("Manage projects via the Ploy API");
	console.log("");
	console.log("Actions:");
	console.log(
		"  list                               List projects (with their IDs)",
	);
	console.log(
		"  deploy <projectId> <ref>           Deploy a project from a git ref",
	);
	console.log(
		"  logs <projectId>                   View recent logs (see 'ploy api logs --help')",
	);
	console.log(
		"  env list <projectId>               List environment variables",
	);
	console.log(
		"  env get <projectId> <key>          Show a single environment variable",
	);
	console.log(
		"  env set <projectId> <key> <value>  Create or update an environment variable",
	);
	console.log(
		"  env rm <projectId> <key>           Delete an environment variable",
	);
	console.log("");
	console.log("Options:");
	console.log(
		"  --org <id>    Limit 'list' to a single organization (default: all)",
	);
	console.log("  --search <q>  Filter 'list' by project name");
	console.log(
		"  --plaintext   Store the value as plaintext instead of a secret (env set)",
	);
	console.log("  --json        Output as JSON (useful for scripts and agents)");
	console.log("  -h, --help    Show this help message");
	console.log("");
	console.log("Examples:");
	console.log("  ploy api project list");
	console.log("  ploy api project list --org org123 --json");
	console.log("  ploy api project deploy proj123 main");
	console.log("  ploy api project deploy proj123 v1.0.0");
	console.log("  ploy api project deploy proj123 abc1234 --json");
	console.log("  ploy api project logs proj123 --since 5m");
	console.log("  ploy api project env list proj123");
	console.log("  ploy api project env get proj123 API_URL");
	console.log("  ploy api project env set proj123 API_KEY sk-123");
	console.log(
		"  ploy api project env set proj123 API_URL https://x --plaintext",
	);
	console.log("  ploy api project env rm proj123 API_KEY");
}

export function parseProjectArgs(args: string[]): ProjectCommandOptions {
	const options: ProjectCommandOptions = {};

	if (args.length === 0 || args[0] === "-h" || args[0] === "--help") {
		printProjectHelp();
		process.exit(0);
	}

	options.action = args[0];

	// Collect positional args (everything that isn't a flag)
	const positionals: string[] = [];
	for (let i = 1; i < args.length; i++) {
		const arg = args[i];
		if (arg === "--plaintext") {
			options.plaintext = true;
		} else if (arg === "--json") {
			options.json = true;
		} else if (arg === "--org" || arg === "--organization") {
			const nextArg = args[i + 1];
			if (!nextArg || nextArg.startsWith("-")) {
				console.error("Error: --org requires a value");
				process.exit(1);
			}
			options.org = nextArg;
			i++;
		} else if (arg === "--search") {
			const nextArg = args[i + 1];
			if (!nextArg || nextArg.startsWith("-")) {
				console.error("Error: --search requires a value");
				process.exit(1);
			}
			options.search = nextArg;
			i++;
		} else if (arg === "-h" || arg === "--help") {
			printProjectHelp();
			process.exit(0);
		} else {
			positionals.push(arg);
		}
	}

	if (options.action === "env") {
		// env <sub-action> <projectId> [key] [value]
		options.envAction = positionals[0];
		options.projectId = positionals[1];
		options.key = positionals[2];
		options.value = positionals[3];
	} else if (options.action === "deploy" || options.action === "redeploy") {
		// deploy <projectId> <ref>
		options.projectId = positionals[0];
		options.ref = positionals[1];
	}

	return options;
}

function requireProjectId(
	projectId: string | undefined,
	usage: string,
): string {
	if (!projectId) {
		console.error("Error: Project ID is required");
		console.error("");
		console.error(usage);
		process.exit(1);
	}
	return projectId;
}

function requireKey(key: string | undefined, usage: string): string {
	if (!key) {
		console.error("Error: Variable key is required");
		console.error("");
		console.error(usage);
		process.exit(1);
	}
	return key;
}

async function fetchProjectsForOrg(
	orgId: string,
	orgName: string,
	search: string | undefined,
): Promise<ProjectListItem[]> {
	const client = await getApiClient();
	const { data, error, response } = (await client.GET("/orgs/{id}/projects", {
		params: {
			path: { id: orgId },
			query: search ? { search } : {},
		},
	})) as {
		data?: ListProjectsResponse;
		error?: { message?: string };
		response: Response;
	};

	if (error || !data) {
		throw new ApiClientError(
			error?.message ?? "Failed to list projects",
			response.status,
		);
	}

	return data.projects.map((project) => ({
		...project,
		organizationName: orgName,
	}));
}

async function listProjects(options: ProjectCommandOptions): Promise<void> {
	try {
		let projects: ProjectListItem[] = [];

		if (options.org) {
			projects = await fetchProjectsForOrg(
				options.org,
				options.org,
				options.search,
			);
		} else {
			const organizations = await fetchOrganizations();
			for (const org of organizations) {
				const orgProjects = await fetchProjectsForOrg(
					org.id,
					org.name,
					options.search,
				);
				projects.push(...orgProjects);
			}
		}

		if (options.json) {
			console.log(JSON.stringify(projects, null, 2));
			return;
		}

		if (projects.length === 0) {
			console.log("No projects found.");
			return;
		}

		console.log("");
		console.log("Projects");
		console.log("========");
		console.log("");
		console.log(
			"ID".padEnd(24) +
				"NAME".padEnd(26) +
				"ORG".padEnd(20) +
				"KIND".padEnd(10) +
				"URL",
		);
		console.log("-".repeat(96));

		for (const p of projects) {
			const id = p.id.padEnd(24);
			const name = p.name.substring(0, 24).padEnd(26);
			const org = (p.organizationName ?? "").substring(0, 18).padEnd(20);
			const kind = p.kind.padEnd(10);
			const url = p.deploymentUrl ?? "";
			console.log(`${id}${name}${org}${kind}${url}`);
		}
		console.log("");
	} catch (error) {
		if (error instanceof ApiClientError) {
			console.error(`Error: ${error.message}`);
			if (error.status === 404 && options.org) {
				console.error(
					"The organization was not found. Run 'ploy api org list' to see available organizations.",
				);
			}
		} else {
			throw error;
		}
		process.exit(1);
	}
}

async function listEnv(options: ProjectCommandOptions): Promise<void> {
	const projectId = requireProjectId(
		options.projectId,
		"Usage: ploy api project env list <projectId>",
	);

	try {
		const client = await getApiClient();
		const { data, error, response } = (await client.GET(
			"/environment-variables/{projectId}",
			{
				params: { path: { projectId } },
			},
		)) as {
			data?: ListEnvResponse;
			error?: { message?: string };
			response: Response;
		};

		if (error || !data) {
			throw new ApiClientError(
				error?.message ?? "Failed to list environment variables",
				response.status,
			);
		}

		const variables = data.variables;

		if (options.json) {
			console.log(JSON.stringify(variables ?? [], null, 2));
			return;
		}

		if (!variables || variables.length === 0) {
			console.log("No environment variables found.");
			return;
		}

		console.log("");
		console.log("Environment Variables");
		console.log("=====================");
		console.log("");
		console.log("KEY".padEnd(30) + "KIND".padEnd(12) + "VALUE");
		console.log("-".repeat(70));

		for (const v of variables) {
			const key = v.key.padEnd(30);
			const kind = v.kind.padEnd(12);
			const value = v.kind === "secret" ? "(hidden)" : (v.value ?? "");
			console.log(`${key}${kind}${value}`);
		}
		console.log("");
	} catch (error) {
		if (error instanceof ApiClientError) {
			console.error(`Error: ${error.message}`);
			if (error.status === 404) {
				console.error(
					"The project was not found. Run 'ploy api project list' to see available project IDs.",
				);
			}
		} else {
			throw error;
		}
		process.exit(1);
	}
}

async function getEnv(options: ProjectCommandOptions): Promise<void> {
	const projectId = requireProjectId(
		options.projectId,
		"Usage: ploy api project env get <projectId> <key>",
	);
	const key = requireKey(
		options.key,
		"Usage: ploy api project env get <projectId> <key>",
	);

	try {
		const client = await getApiClient();
		const { data, error, response } = (await client.GET(
			"/environment-variables/{projectId}",
			{
				params: { path: { projectId } },
			},
		)) as {
			data?: ListEnvResponse;
			error?: { message?: string };
			response: Response;
		};

		if (error || !data) {
			throw new ApiClientError(
				error?.message ?? "Failed to fetch environment variables",
				response.status,
			);
		}

		const variable = data.variables.find((v) => v.key === key);
		if (!variable) {
			console.error(`Error: Environment variable '${key}' not found.`);
			process.exit(1);
		}

		if (variable.kind === "secret") {
			console.log(
				`${key} is a secret; its value is hidden and cannot be read back.`,
			);
		} else {
			console.log(variable.value ?? "");
		}
	} catch (error) {
		if (error instanceof ApiClientError) {
			console.error(`Error: ${error.message}`);
			if (error.status === 404) {
				console.error(
					"The project was not found. Run 'ploy api project list' to see available project IDs.",
				);
			}
		} else {
			throw error;
		}
		process.exit(1);
	}
}

async function setEnv(options: ProjectCommandOptions): Promise<void> {
	const projectId = requireProjectId(
		options.projectId,
		"Usage: ploy api project env set <projectId> <key> <value>",
	);
	const key = requireKey(
		options.key,
		"Usage: ploy api project env set <projectId> <key> <value>",
	);
	if (options.value === undefined) {
		console.error("Error: Variable value is required");
		console.error("");
		console.error("Usage: ploy api project env set <projectId> <key> <value>");
		process.exit(1);
	}
	const value = options.value;
	const kind = options.plaintext ? "plaintext" : "secret";

	try {
		const client = await getApiClient();

		// Look up an existing variable with this key to decide create vs update
		const {
			data: listData,
			error: listError,
			response: listResponse,
		} = (await client.GET("/environment-variables/{projectId}", {
			params: { path: { projectId } },
		})) as {
			data?: ListEnvResponse;
			error?: { message?: string };
			response: Response;
		};

		if (listError || !listData) {
			throw new ApiClientError(
				listError?.message ?? "Failed to fetch environment variables",
				listResponse.status,
			);
		}

		const existing = listData.variables.find((v) => v.key === key);

		if (existing) {
			const { data, error, response } = (await client.PATCH(
				"/environment-variables/{projectId}/{variableId}",
				{
					params: { path: { projectId, variableId: existing.id } },
					body: { value, kind },
				},
			)) as {
				data?: UpdateEnvResponse;
				error?: { message?: string };
				response: Response;
			};

			if (error || !data) {
				throw new ApiClientError(
					error?.message ?? "Failed to update environment variable",
					response.status,
				);
			}

			console.log(`Updated ${key} (${kind}).`);
		} else {
			const { data, error, response } = (await client.POST(
				"/environment-variables/{projectId}",
				{
					params: { path: { projectId } },
					body: { key, value, kind },
				},
			)) as {
				data?: CreateEnvResponse;
				error?: { message?: string };
				response: Response;
			};

			if (error || !data) {
				throw new ApiClientError(
					error?.message ?? "Failed to create environment variable",
					response.status,
				);
			}

			console.log(`Created ${key} (${kind}).`);
		}
	} catch (error) {
		if (error instanceof ApiClientError) {
			console.error(`Error: ${error.message}`);
			if (error.status === 404) {
				console.error(
					"The project was not found. Run 'ploy api project list' to see available project IDs.",
				);
			}
		} else {
			throw error;
		}
		process.exit(1);
	}
}

async function removeEnv(options: ProjectCommandOptions): Promise<void> {
	const projectId = requireProjectId(
		options.projectId,
		"Usage: ploy api project env rm <projectId> <key>",
	);
	const key = requireKey(
		options.key,
		"Usage: ploy api project env rm <projectId> <key>",
	);

	try {
		const client = await getApiClient();

		const {
			data: listData,
			error: listError,
			response: listResponse,
		} = (await client.GET("/environment-variables/{projectId}", {
			params: { path: { projectId } },
		})) as {
			data?: ListEnvResponse;
			error?: { message?: string };
			response: Response;
		};

		if (listError || !listData) {
			throw new ApiClientError(
				listError?.message ?? "Failed to fetch environment variables",
				listResponse.status,
			);
		}

		const existing = listData.variables.find((v) => v.key === key);
		if (!existing) {
			console.error(`Error: Environment variable '${key}' not found.`);
			process.exit(1);
		}

		const { data, error, response } = (await client.DELETE(
			"/environment-variables/{projectId}/{variableId}",
			{
				params: { path: { projectId, variableId: existing.id } },
			},
		)) as {
			data?: DeleteEnvResponse;
			error?: { message?: string };
			response: Response;
		};

		if (error || !data) {
			throw new ApiClientError(
				error?.message ?? "Failed to delete environment variable",
				response.status,
			);
		}

		console.log(`Deleted ${key}.`);
	} catch (error) {
		if (error instanceof ApiClientError) {
			console.error(`Error: ${error.message}`);
			if (error.status === 404) {
				console.error(
					"The project was not found. Run 'ploy api project list' to see available project IDs.",
				);
			}
		} else {
			throw error;
		}
		process.exit(1);
	}
}

async function deployProject(options: ProjectCommandOptions): Promise<void> {
	const usage = "Usage: ploy api project deploy <projectId> <ref>";
	const projectId = requireProjectId(options.projectId, usage);
	const ref = options.ref;
	if (!ref) {
		console.error("Error: A git reference is required");
		console.error(
			"Provide a branch name, tag name, or commit SHA to deploy from.",
		);
		console.error("");
		console.error(usage);
		process.exit(1);
	}

	try {
		const client = await getApiClient();
		const { data, error, response } = (await client.POST(
			"/projects/{id}/deploy",
			{
				params: { path: { id: projectId } },
				body: { ref },
			},
		)) as {
			data?: DeployResponse;
			error?: { message?: string };
			response: Response;
		};

		if (error || !data) {
			throw new ApiClientError(
				error?.message ?? "Failed to deploy project",
				response.status,
			);
		}

		if (options.json) {
			console.log(JSON.stringify(data, null, 2));
			return;
		}

		const { deployment, resolvedFrom, isNewDeployment } = data;
		const commitDisplay =
			deployment.commitSha.length >= 8
				? deployment.commitSha.substring(0, 8)
				: deployment.commitSha;

		console.log("");
		console.log(
			isNewDeployment ? "Deployment started" : "Deployment already in progress",
		);
		console.log("");
		console.log(`  Deployment ID: ${deployment.id}`);
		console.log(
			`  Ref:           ${resolvedFrom.inputRef} (${resolvedFrom.refType})`,
		);
		console.log(`  Branch:        ${deployment.branch}`);
		console.log(`  Commit:        ${commitDisplay}`);
		if (deployment.commitMessage) {
			console.log(`  Message:       ${deployment.commitMessage}`);
		}
		console.log(`  Status:        ${deployment.status}`);
		console.log(`  URL:           ${deployment.url}`);
		console.log("");
		console.log(
			`Follow build logs with 'ploy api deployment logs ${deployment.id}'`,
		);
		console.log("");
	} catch (error) {
		if (error instanceof ApiClientError) {
			console.error(`Error: ${error.message}`);
			if (error.status === 404) {
				console.error(
					"The project was not found. Run 'ploy api project list' to see available project IDs.",
				);
			} else if (error.status === 400) {
				console.error(
					"The git reference could not be resolved. Check the branch, tag, or commit SHA.",
				);
			}
		} else {
			throw error;
		}
		process.exit(1);
	}
}

async function envCommand(options: ProjectCommandOptions): Promise<void> {
	switch (options.envAction) {
		case "list":
		case "ls":
			await listEnv(options);
			break;

		case "get":
			await getEnv(options);
			break;

		case "set":
		case "add":
			await setEnv(options);
			break;

		case "rm":
		case "remove":
		case "delete":
			await removeEnv(options);
			break;

		default:
			console.error(`Unknown env action: ${options.envAction ?? ""}`);
			console.error("");
			console.error("Available env actions: list, get, set, rm");
			console.error("");
			console.error("Run 'ploy api project --help' for more information");
			process.exit(1);
	}
}

export async function projectCommand(
	options: ProjectCommandOptions,
): Promise<void> {
	const { action } = options;

	if (!action) {
		printProjectHelp();
		process.exit(1);
	}

	switch (action) {
		case "list":
		case "ls":
			await listProjects(options);
			break;

		case "deploy":
		case "redeploy":
			await deployProject(options);
			break;

		case "env":
			await envCommand(options);
			break;

		case "-h":
		case "--help":
			printProjectHelp();
			process.exit(0);
			break;

		default:
			console.error(`Unknown action: ${action}`);
			console.error("");
			console.error("Available actions: list, deploy, logs, env");
			console.error("");
			console.error("Run 'ploy api project --help' for more information");
			process.exit(1);
	}
}

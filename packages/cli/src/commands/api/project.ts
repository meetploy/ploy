/**
 * Project subcommand for API
 *
 * Actions:
 *   env list <projectId>              List environment variables
 *   env get <projectId> <key>         Show a single environment variable
 *   env set <projectId> <key> <value> Create or update an environment variable
 *   env rm <projectId> <key>          Delete an environment variable
 */

import { ApiClientError, getApiClient } from "@/lib/api-client.js";

import type { paths } from "@/lib/api/v1.js";

type ListEnvResponse =
	paths["/environment-variables/{projectId}"]["get"]["responses"]["200"]["content"]["application/json"];
type CreateEnvResponse =
	paths["/environment-variables/{projectId}"]["post"]["responses"]["201"]["content"]["application/json"];
type UpdateEnvResponse =
	paths["/environment-variables/{projectId}/{variableId}"]["patch"]["responses"]["200"]["content"]["application/json"];
type DeleteEnvResponse =
	paths["/environment-variables/{projectId}/{variableId}"]["delete"]["responses"]["200"]["content"]["application/json"];

export interface ProjectCommandOptions {
	action?: string;
	envAction?: string;
	projectId?: string;
	key?: string;
	value?: string;
	plaintext?: boolean;
}

export function printProjectHelp() {
	console.log("Usage: ploy api project <action> [options]");
	console.log("");
	console.log("Manage projects via the Ploy API");
	console.log("");
	console.log("Actions:");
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
		"  --plaintext   Store the value as plaintext instead of a secret (env set)",
	);
	console.log("  -h, --help    Show this help message");
	console.log("");
	console.log("Examples:");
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
				console.error("The project was not found. Check the project ID.");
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
				console.error("The project was not found. Check the project ID.");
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
				console.error("The project was not found. Check the project ID.");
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
				console.error("The project was not found. Check the project ID.");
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
			console.error("Available actions: env");
			console.error("");
			console.error("Run 'ploy api project --help' for more information");
			process.exit(1);
	}
}

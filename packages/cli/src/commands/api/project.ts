/**
 * Project subcommand for API
 */

import { Command, Option } from "commander";

import { ApiClientError, getApiClient } from "@/lib/api-client.js";

import { createLogsCommand } from "./logs.js";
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

export interface ProjectListOptions {
	org?: string;
	organization?: string;
	search?: string;
	json?: boolean;
}

export interface ProjectDeployOptions {
	json?: boolean;
}

export interface EnvSetOptions {
	plaintext?: boolean;
}

export function createProjectCommand(): Command {
	const project = new Command("project")
		.alias("projects")
		.description("Manage projects via the Ploy API");

	project
		.command("list")
		.alias("ls")
		.description("List projects (with their IDs)")
		.option("--org <id>", "Limit to a single organization (default: all)")
		.addOption(new Option("--organization <id>").hideHelp())
		.option("--search <q>", "Filter by project name")
		.option("--json", "Output as JSON (useful for scripts and agents)")
		.action(async (options: ProjectListOptions) => {
			await listProjects({
				...options,
				org: options.org ?? options.organization,
			});
		});

	project
		.command("deploy <projectId> <ref>")
		.alias("redeploy")
		.description("Deploy a project from a git ref (branch, tag, or commit)")
		.option("--json", "Output as JSON")
		.addHelpText(
			"after",
			[
				"",
				"Examples:",
				"  ploy api project deploy proj123 main",
				"  ploy api project deploy proj123 v1.0.0",
				"  ploy api project deploy proj123 abc1234 --json",
			].join("\n"),
		)
		.action(
			async (projectId: string, ref: string, options: ProjectDeployOptions) => {
				await deployProject(projectId, ref, options);
			},
		);

	project.addCommand(createLogsCommand());

	const env = project
		.command("env")
		.description("Manage project environment variables");

	env
		.command("list <projectId>")
		.alias("ls")
		.description("List environment variables")
		.option("--json", "Output as JSON")
		.action(async (projectId: string, options: { json?: boolean }) => {
			await listEnv(projectId, options);
		});

	env
		.command("get <projectId> <key>")
		.description("Show a single environment variable")
		.action(async (projectId: string, key: string) => {
			await getEnv(projectId, key);
		});

	env
		.command("set <projectId> <key> <value>")
		.alias("add")
		.description("Create or update an environment variable")
		.option("--plaintext", "Store the value as plaintext instead of a secret")
		.action(
			async (
				projectId: string,
				key: string,
				value: string,
				options: EnvSetOptions,
			) => {
				await setEnv(projectId, key, value, options);
			},
		);

	env
		.command("rm <projectId> <key>")
		.aliases(["remove", "delete"])
		.description("Delete an environment variable")
		.action(async (projectId: string, key: string) => {
			await removeEnv(projectId, key);
		});

	return project;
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

export async function listProjects(options: ProjectListOptions): Promise<void> {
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

export async function listEnv(
	projectId: string,
	options: { json?: boolean },
): Promise<void> {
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

export async function getEnv(projectId: string, key: string): Promise<void> {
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

export async function setEnv(
	projectId: string,
	key: string,
	value: string,
	options: EnvSetOptions,
): Promise<void> {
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

export async function removeEnv(projectId: string, key: string): Promise<void> {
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

export async function deployProject(
	projectId: string,
	ref: string,
	options: ProjectDeployOptions,
): Promise<void> {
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

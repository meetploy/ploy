/* eslint-disable no-console */
/**
 * Project subcommand for API
 */

import { createInterface } from "node:readline/promises";

import { Command, Option } from "commander";

import { ApiClientError, getApiClient } from "@/lib/api-client.js";

import { printDeploymentUrls } from "./deployment.js";
import { createErrorAlertsCommand } from "./error-alerts.js";
import { createLogsCommand } from "./logs.js";
import { fetchOrganizations } from "./org.js";
import { createRequestLogsCommand } from "./request-logs.js";
import { createSandboxPolicyCommand } from "./sandbox-policy.js";
import { createSandboxRecipeCommand } from "./sandbox-recipe.js";
import { createSandboxCommand } from "./sandbox.js";

import type { paths } from "@/lib/api/v1.js";

export interface EnvReadOptions {
	json?: boolean;
	reveal?: boolean;
}

type ListProjectsResponse =
	paths["/orgs/{id}/projects"]["get"]["responses"]["200"]["content"]["application/json"];
type ListRepositoriesResponse =
	paths["/github/repositories"]["get"]["responses"]["200"]["content"]["application/json"];
type CreateProjectResponse =
	paths["/projects"]["post"]["responses"]["201"]["content"]["application/json"];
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
type GetProjectResponse =
	paths["/projects/{id}"]["get"]["responses"]["200"]["content"]["application/json"];
type DeleteProjectResponse =
	paths["/projects/{id}"]["delete"]["responses"]["200"]["content"]["application/json"];

export interface ProjectListOptions {
	org?: string;
	organization?: string;
	search?: string;
	json?: boolean;
}

export interface ProjectDeployOptions {
	clearCache?: boolean;
	json?: boolean;
}

export interface ProjectDeleteOptions {
	yes?: boolean;
	json?: boolean;
}

export interface ProjectCreateOptions {
	org: string;
	source?: "github" | "ploy";
	repositoryId?: string;
	defaultBranch?: string;
	name?: string;
	description?: string;
	visibility?: "public" | "private";
	kind: "static" | "dynamic";
	ployConfig?: string;
	json?: boolean;
}

export interface EnvSetOptions {
	plaintext?: boolean;
	stdin?: boolean;
	json?: boolean;
}

export function createProjectCommand(): Command {
	const project = new Command("project")
		.alias("projects")
		.description("Manage projects via the Ploy API");

	project
		.command("create [repository]")
		.description(
			"Create a project from a GitHub repository (owner/name) or a Ploy Git repository",
		)
		.requiredOption("--org <id>", "Organization ID")
		.addOption(
			new Option("--source <source>", "Where the code lives")
				.choices(["github", "ploy"])
				.default("github"),
		)
		.option(
			"--repository-id <id>",
			"Existing Ploy Git repository ID (with --source ploy)",
		)
		.option(
			"--default-branch <branch>",
			"Production branch of a new Ploy Git repository",
		)
		.option("--name <name>", "Project name (default: repository name)")
		.option("--description <text>", "Project description")
		.addOption(
			new Option("--visibility <visibility>", "Project visibility").choices([
				"public",
				"private",
			]),
		)
		.addOption(
			new Option("--kind <kind>", "Project kind")
				.choices(["static", "dynamic"])
				.default("dynamic"),
		)
		.option(
			"--ploy-config <path>",
			"Repo-relative path to ploy.yaml for monorepos",
		)
		.option("--json", "Output as JSON")
		.addHelpText(
			"after",
			[
				"",
				"Examples:",
				"  ploy api project create owner/repo --org org123",
				"  ploy api project create owner/repo --org org123 --kind static",
				"  ploy api project create owner/repo --org org123 --name web --json",
				"  ploy api project create my-app --source ploy --org org123",
				"  ploy api project create --source ploy --repository-id repo123 --org org123",
			].join("\n"),
		)
		.action(
			async (repository: string | undefined, options: ProjectCreateOptions) => {
				if (options.source === "ploy") {
					await createPloyProject(repository, options);
					return;
				}
				if (!repository) {
					console.error(
						"Error: Pass the GitHub repository as owner/name, or use --source ploy.",
					);
					process.exit(1);
				}
				await createProject(repository, options);
			},
		);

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
		.option(
			"--clear-cache",
			"Build in a fresh environment instead of reusing the branch's build cache",
		)
		.option("--json", "Output as JSON")
		.addHelpText(
			"after",
			[
				"",
				"Examples:",
				"  ploy api project deploy proj123 main",
				"  ploy api project deploy proj123 v1.0.0",
				"  ploy api project deploy proj123 abc1234 --json",
				"  ploy api project redeploy proj123 main --clear-cache",
			].join("\n"),
		)
		.action(
			async (projectId: string, ref: string, options: ProjectDeployOptions) => {
				await deployProject(projectId, ref, options);
			},
		);

	project
		.command("delete <projectId>")
		.aliases(["rm", "remove"])
		.description(
			"Delete a project (organization owners and admins only, irreversible)",
		)
		.option("--yes", "Skip the interactive confirmation")
		.option("--json", "Output as JSON")
		.addHelpText(
			"after",
			[
				"",
				"Deleting a project stops its builds and removes its deployments.",
				"This cannot be undone.",
				"",
				"Examples:",
				"  ploy api project delete proj123",
				"  ploy api project delete proj123 --yes",
				"  ploy api project delete proj123 --yes --json",
			].join("\n"),
		)
		.action(async (projectId: string, options: ProjectDeleteOptions) => {
			await deleteProject(projectId, options);
		});

	project.addCommand(createLogsCommand());
	project.addCommand(createErrorAlertsCommand());
	project.addCommand(createRequestLogsCommand());
	project.addCommand(createSandboxPolicyCommand());
	project.addCommand(createSandboxRecipeCommand());
	project.addCommand(createSandboxCommand());

	const env = project
		.command("env")
		.description("Manage project environment variables");

	env
		.command("list <projectId>")
		.alias("ls")
		.description("List environment variables (values redacted by default)")
		.option("--json", "Output as JSON")
		.option("--reveal", "Explicitly reveal values returned by the API")
		.action(async (projectId: string, options: EnvReadOptions) => {
			await listEnv(projectId, options);
		});

	env
		.command("get <projectId> <key>")
		.description(
			"Show a single environment variable (value redacted by default)",
		)
		.option("--json", "Output as JSON")
		.option("--reveal", "Explicitly reveal the value returned by the API")
		.action(async (projectId: string, key: string, options: EnvReadOptions) => {
			await getEnv(projectId, key, options);
		});

	env
		.command("set <projectId> <key> [value]")
		.alias("add")
		.description(
			"Create or update an environment variable (metadata output only)",
		)
		.option(
			"--stdin",
			"Read the exact value from non-interactive stdin instead of an argument",
		)
		.option("--plaintext", "Store the value as plaintext instead of a secret")
		.option(
			"--json",
			"Output the metadata of this write as JSON, including its version",
		)
		// Values such as NODE_OPTIONS="--max-old-space-size=6144" start with a
		// dash; take them as the value instead of rejecting an unknown option.
		// (A "--" separator can't be used: the CLI strips it for pnpm scripts.)
		.allowUnknownOption()
		.configureOutput({
			writeErr: () => {
				console.error("Error: Invalid environment variable arguments.");
			},
		})
		.action(
			async (
				projectId: string,
				key: string,
				value: string | undefined,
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

async function fetchRepository(
	fullName: string,
): Promise<ListRepositoriesResponse["repositories"][number]> {
	const client = await getApiClient();
	const { data, error, response } = await client.GET("/github/repositories", {
		params: {
			query: {
				search: fullName,
				per_page: "100",
				source: "database",
			},
		},
	});

	if (error || !data) {
		throw new ApiClientError(
			error?.error ?? "Failed to list repositories",
			response.status,
		);
	}

	const repository = data.repositories.find(
		(candidate) => candidate.full_name.toLowerCase() === fullName.toLowerCase(),
	);
	if (!repository) {
		throw new ApiClientError(
			`Repository '${fullName}' was not found. Make sure the Ploy GitHub App has access to it.`,
			404,
		);
	}

	return repository;
}

export async function createProject(
	repositoryFullName: string,
	options: ProjectCreateOptions,
): Promise<void> {
	try {
		const repository = await fetchRepository(repositoryFullName);
		const client = await getApiClient();
		const { data, error, response } = (await client.POST("/projects", {
			body: {
				name: options.name ?? repository.name,
				organizationId: options.org,
				repositoryId: repository.id.toString(),
				description:
					options.description ?? repository.description ?? repository.full_name,
				visibility:
					options.visibility ?? (repository.private ? "private" : "public"),
				kind: options.kind,
				...(options.ployConfig ? { ployConfigPath: options.ployConfig } : {}),
			},
		})) as {
			data?: CreateProjectResponse;
			error?: { message?: string };
			response: Response;
		};

		if (error || !data) {
			throw new ApiClientError(
				error?.message ?? "Failed to create project",
				response.status,
			);
		}

		if (options.json) {
			console.log(JSON.stringify(data.project, null, 2));
			return;
		}

		console.log("");
		console.log("Project created");
		console.log("");
		console.log(`  Project ID:   ${data.project.id}`);
		console.log(`  Name:         ${data.project.name}`);
		console.log(`  Repository:   ${repository.full_name}`);
		console.log(`  Kind:         ${data.project.kind}`);
		console.log(
			`  URL:          ${data.project.urls?.production ?? data.project.deploymentUrl}`,
		);
		printPreviewAccess(data.project);
		console.log("");
	} catch (error) {
		if (error instanceof ApiClientError) {
			console.error(`Error: ${error.message}`);
			if (error.status === 403) {
				console.error(
					"Check that you can create projects in this organization and access the repository.",
				);
			}
		} else {
			throw error;
		}
		process.exit(1);
	}
}

function printPreviewAccess(project: { deploymentProtection?: string }): void {
	if (project.deploymentProtection === "previews") {
		console.log(
			"  Previews:     Private. Branch and commit URLs need a Ploy sign-in as a member of this organization.",
		);
	}
}

export async function createPloyProject(
	repositoryName: string | undefined,
	options: ProjectCreateOptions,
): Promise<void> {
	try {
		const name = options.name ?? repositoryName;
		if (!options.repositoryId && !repositoryName) {
			throw new ApiClientError(
				"Pass a name for the new Ploy Git repository, or --repository-id for an existing one.",
				400,
			);
		}
		const client = await getApiClient();
		const { data, error, response } = (await client.POST("/projects", {
			body: {
				name: name ?? "app",
				organizationId: options.org,
				source: "ploy",
				kind: options.kind,
				visibility: options.visibility ?? "private",
				...(options.description ? { description: options.description } : {}),
				...(options.ployConfig ? { ployConfigPath: options.ployConfig } : {}),
				...(options.repositoryId
					? { repositoryId: options.repositoryId }
					: {
							newRepository: {
								name: repositoryName ?? "",
								...(options.defaultBranch
									? { defaultBranch: options.defaultBranch }
									: {}),
							},
						}),
			},
		})) as {
			data?: CreateProjectResponse;
			error?: { message?: string };
			response: Response;
		};

		if (error || !data) {
			throw new ApiClientError(
				error?.message ?? "Failed to create project",
				response.status,
			);
		}

		if (options.json) {
			console.log(
				JSON.stringify(
					{ project: data.project, repository: data.repository },
					null,
					2,
				),
			);
			return;
		}

		const branch = data.repository?.defaultBranch ?? "main";
		console.log("");
		console.log("Project created");
		console.log("");
		console.log(`  Project ID:   ${data.project.id}`);
		console.log(`  Name:         ${data.project.name}`);
		console.log(`  Repository:   ${data.repository?.name ?? "-"} (Ploy Git)`);
		console.log(`  Branch:       ${branch}`);
		printPreviewAccess(data.project);
		console.log("");
		console.log("Next steps:");
		console.log(`  ploy git remote --project ${data.project.id} --add`);
		console.log(`  git push -u ploy ${branch}`);
		console.log("");
		console.log("Or push without configuring a remote:");
		console.log(`  ploy push --project ${data.project.id}`);
		console.log("");
	} catch (error) {
		if (error instanceof ApiClientError) {
			console.error(`Error: ${error.message}`);
			process.exit(1);
		}
		throw error;
	}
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
			const url = p.urls
				? [p.urls.production, ...p.urls.domains].join(", ")
				: p.deploymentUrl;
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
	options: EnvReadOptions = {},
): Promise<void> {
	try {
		const client = await getApiClient();
		const { data, error, response } = (await client.GET(
			"/environment-variables/{projectId}",
			{ params: { path: { projectId } } },
		)) as { data?: ListEnvResponse; error?: unknown; response: Response };
		if (error || !data) {
			throw new ApiClientError(
				"Unable to list environment variables",
				response.status,
			);
		}
		const variables = data.variables.map((variable) =>
			environmentMetadata(variable, options.reveal),
		);
		if (options.json) {
			console.log(JSON.stringify(variables, null, 2));
			return;
		}
		if (variables.length === 0) {
			console.log("No environment variables found.");
			return;
		}
		console.log("");
		console.log("Environment Variables");
		console.log("=====================");
		console.log("");
		console.log("KEY".padEnd(30) + "KIND".padEnd(12) + "VALUE");
		console.log("-".repeat(70));
		for (const variable of variables) {
			console.log(
				`${variable.key.padEnd(30)}${variable.kind.padEnd(12)}${variable.value ?? "(unavailable)"}`,
			);
		}
		console.log("");
	} catch (error) {
		reportEnvironmentError("list", error);
	}
}

export async function getEnv(
	projectId: string,
	key: string,
	options: EnvReadOptions = {},
): Promise<void> {
	try {
		const client = await getApiClient();
		const { data, error, response } = (await client.GET(
			"/environment-variables/{projectId}",
			{ params: { path: { projectId } } },
		)) as { data?: ListEnvResponse; error?: unknown; response: Response };
		if (error || !data) {
			throw new ApiClientError(
				"Unable to fetch environment variables",
				response.status,
			);
		}
		const variable = data.variables.find((variable) => variable.key === key);
		if (!variable) {
			console.error(`Error: Environment variable '${key}' not found.`);
			process.exit(1);
		}
		if (options.json) {
			console.log(
				JSON.stringify(environmentMetadata(variable, options.reveal), null, 2),
			);
			return;
		}
		if (!options.reveal) {
			console.log("[REDACTED]");
			return;
		}
		if (variable.value === null || variable.value === undefined) {
			console.log(
				`${key} is a secret; its value is hidden and cannot be read back.`,
			);
		} else {
			console.log(variable.value);
		}
	} catch (error) {
		reportEnvironmentError("get", error);
	}
}

export async function setEnv(
	projectId: string,
	key: string,
	value: string | undefined,
	options: EnvSetOptions,
): Promise<void> {
	if (options.stdin && value !== undefined) {
		console.error("Error: Pass either a value argument or --stdin, not both.");
		process.exit(1);
	}
	if (!options.stdin && value === undefined) {
		console.error(
			"Error: A value argument is required unless --stdin is used.",
		);
		process.exit(1);
	}
	const kind = options.plaintext ? "plaintext" : "secret";
	let wroteRenamedId: string | undefined;

	try {
		const environmentValue = options.stdin
			? await readEnvironmentValue()
			: (value ?? "");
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
					body: { value: environmentValue, kind, expectedKey: key },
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

			// An API that predates expectedKey ignores it.
			if (data.variable.key !== key) {
				wroteRenamedId = existing.id;
			} else {
				console.log(
					options.json
						? JSON.stringify(environmentMetadata(data.variable), null, 2)
						: `Updated ${key} (${kind}).`,
				);
			}
		} else {
			const { data, error, response } = (await client.POST(
				"/environment-variables/{projectId}",
				{
					params: { path: { projectId } },
					body: { key, value: environmentValue, kind },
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

			console.log(
				options.json
					? JSON.stringify(environmentMetadata(data.variable), null, 2)
					: `Created ${key} (${kind}).`,
			);
		}
	} catch (error) {
		reportEnvironmentError("set", error);
	}

	if (wroteRenamedId !== undefined) {
		console.error(
			`Error: ${key} was renamed during the update, and this API version cannot prevent that. The value was written to the renamed variable (ID ${wroteRenamedId}). Check it.`,
		);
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
		reportEnvironmentError("remove", error);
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
				body: options.clearCache ? { ref, clearCache: true } : { ref },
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
		printDeploymentUrls(deployment, 15);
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
async function fetchProject(
	projectId: string,
): Promise<GetProjectResponse["project"]> {
	const client = await getApiClient();
	const { data, error, response } = (await client.GET("/projects/{id}", {
		params: { path: { id: projectId } },
	})) as {
		data?: GetProjectResponse;
		error?: { message?: string };
		response: Response;
	};

	if (error || !data) {
		throw new ApiClientError(
			error?.message ?? "Failed to fetch project",
			response.status,
		);
	}

	return data.project;
}
async function confirmProjectName(expected: string): Promise<boolean> {
	const rl = createInterface({
		input: process.stdin,
		output: process.stdout,
	});
	try {
		const answer = await rl.question(
			`Type the project name '${expected}' to confirm deletion: `,
		);
		return answer.trim() === expected;
	} finally {
		rl.close();
	}
}
async function readEnvironmentValue(): Promise<string> {
	if (process.stdin.isTTY) {
		throw new Error(
			"Environment values must be piped through non-interactive stdin",
		);
	}
	const chunks: Buffer[] = [];
	let length = 0;
	for await (const chunk of process.stdin) {
		const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
		length += bytes.length;
		if (length > 1024 * 1024) {
			throw new Error("Environment input exceeds the size limit");
		}
		chunks.push(bytes);
	}
	return new TextDecoder("utf-8", { fatal: true }).decode(
		Buffer.concat(chunks),
	);
}

function reportEnvironmentError(action: string, error: unknown): never {
	// Server/network errors may reflect submitted or stored secrets. Never print their text.
	const status =
		error instanceof ApiClientError &&
		Number.isInteger(error.status) &&
		error.status >= 100 &&
		error.status <= 599
			? error.status
			: undefined;
	console.error(
		`Error: Unable to ${action} environment variables${status ? ` (HTTP ${String(status)})` : ""}.`,
	);
	if (status === 404) {
		console.error(
			"The project was not found. Run 'ploy api project list' to see available project IDs.",
		);
	}
	if (status === 409) {
		console.error(
			"Another request changed or created this variable. Nothing was written. Check it before you try again.",
		);
	}
	process.exit(1);
}

function environmentMetadata(
	variable: ListEnvResponse["variables"][number],
	reveal = false,
) {
	return {
		id: variable.id,
		key: variable.key,
		kind: variable.kind,
		// Absent from APIs that predate versions.
		version: variable.version ?? null,
		value: reveal ? (variable.value ?? null) : "[REDACTED]",
	};
}

export async function deleteProject(
	projectId: string,
	options: ProjectDeleteOptions,
): Promise<void> {
	try {
		const project = await fetchProject(projectId);

		if (!options.yes) {
			if (!process.stdin.isTTY) {
				console.error(
					`Error: Deleting '${project.name}' is irreversible. Re-run with --yes to confirm.`,
				);
				process.exit(1);
			}

			console.log("");
			console.log(`This permanently deletes '${project.name}' (${project.id})`);
			console.log(
				"along with its deployments and settings. This cannot be undone.",
			);
			console.log("");

			const confirmed = await confirmProjectName(project.name);
			if (!confirmed) {
				console.error("Error: The name did not match. Nothing was deleted.");
				process.exit(1);
			}
		}

		const client = await getApiClient();
		const { data, error, response } = (await client.DELETE("/projects/{id}", {
			params: { path: { id: projectId } },
		})) as {
			data?: DeleteProjectResponse;
			error?: { message?: string };
			response: Response;
		};

		if (error || !data) {
			throw new ApiClientError(
				error?.message ?? "Failed to delete project",
				response.status,
			);
		}

		if (options.json) {
			console.log(
				JSON.stringify(
					{ id: project.id, name: project.name, deleted: true },
					null,
					2,
				),
			);
			return;
		}

		console.log(`Deleted project ${project.name} (${project.id}).`);
	} catch (error) {
		if (error instanceof ApiClientError) {
			console.error(`Error: ${error.message}`);
			if (error.status === 403) {
				console.error(
					"Only organization owners and admins can delete a project.",
				);
			} else if (error.status === 404) {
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

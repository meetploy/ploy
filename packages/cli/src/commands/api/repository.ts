/* eslint-disable no-console */
/**
 * Repository subcommand for API — Ploy Git repositories.
 */

import { createInterface } from "node:readline/promises";

import { Command, Option } from "commander";

import { parseTtlOption } from "@/commands/git.js";
import { ApiClientError, getApiClient } from "@/lib/api-client.js";
import { mintRemoteUrl } from "@/lib/project-ref.js";

import { maskGitRemoteUrl, redactUrlCredentials } from "@meetploy/shared";

import type { paths } from "@/lib/api/v1.js";

type ListRepositoriesResponse =
	paths["/orgs/{orgId}/repositories"]["get"]["responses"]["200"]["content"]["application/json"];
type CreateRepositoryResponse =
	paths["/orgs/{orgId}/repositories"]["post"]["responses"]["201"]["content"]["application/json"];
type GetRepositoryResponse =
	paths["/orgs/{orgId}/repositories/{repositoryId}"]["get"]["responses"]["200"]["content"]["application/json"];
type DeleteRepositoryResponse =
	paths["/orgs/{orgId}/repositories/{repositoryId}"]["delete"]["responses"]["200"]["content"]["application/json"];

export interface RepositoryListOptions {
	org: string;
	provider?: "ploy";
	json?: boolean;
}

export interface RepositoryCreateOptions {
	org: string;
	defaultBranch?: string;
	json?: boolean;
}

export interface RepositoryDeleteOptions {
	org: string;
	yes?: boolean;
	json?: boolean;
}

export interface RepositoryRemoteUrlOptions {
	ttl?: string;
	readOnly?: boolean;
	json?: boolean;
}

function errorMessage(error: unknown, fallback: string): string {
	return error && typeof error === "object" && "message" in error
		? String(error.message)
		: fallback;
}

function handleError(error: unknown): never {
	if (error instanceof ApiClientError) {
		console.error(`Error: ${redactUrlCredentials(error.message)}`);
		process.exit(1);
	}
	throw error;
}

export async function listRepositories(
	options: RepositoryListOptions,
): Promise<void> {
	try {
		const client = await getApiClient();
		const { data, error, response } = (await client.GET(
			"/orgs/{orgId}/repositories",
			{
				params: {
					path: { orgId: options.org },
					query: { provider: options.provider ?? "ploy" },
				},
			},
		)) as {
			data?: ListRepositoriesResponse;
			error?: unknown;
			response: Response;
		};
		if (error || !data) {
			throw new ApiClientError(
				errorMessage(error, "Failed to list repositories"),
				response.status,
			);
		}

		if (options.json) {
			console.log(JSON.stringify(data.repositories, null, 2));
			return;
		}
		if (data.repositories.length === 0) {
			console.log("No Ploy Git repositories in this organization.");
			return;
		}
		console.log("");
		for (const repository of data.repositories) {
			console.log(
				`  ${repository.id}  ${repository.name}  (${repository.defaultBranch})${repository.connected ? "  in use" : ""}`,
			);
		}
		console.log("");
	} catch (error) {
		handleError(error);
	}
}

export async function createRepository(
	name: string,
	options: RepositoryCreateOptions,
): Promise<void> {
	try {
		const client = await getApiClient();
		const { data, error, response } = (await client.POST(
			"/orgs/{orgId}/repositories",
			{
				params: { path: { orgId: options.org } },
				body: {
					name,
					...(options.defaultBranch
						? { defaultBranch: options.defaultBranch }
						: {}),
				},
			},
		)) as {
			data?: CreateRepositoryResponse;
			error?: unknown;
			response: Response;
		};
		if (error || !data) {
			throw new ApiClientError(
				errorMessage(error, "Failed to create repository"),
				response.status,
			);
		}

		if (options.json) {
			console.log(JSON.stringify(data.repository, null, 2));
			return;
		}
		console.log("");
		console.log("Repository created");
		console.log("");
		console.log(`  Repository ID:   ${data.repository.id}`);
		console.log(`  Name:            ${data.repository.name}`);
		console.log(`  Default branch:  ${data.repository.defaultBranch}`);
		console.log("");
		console.log("Next: create a project from it with");
		console.log(
			`  ploy api project create --source ploy --repository-id ${data.repository.id} --org ${options.org}`,
		);
		console.log("");
	} catch (error) {
		handleError(error);
	}
}

export async function repositoryRemoteUrl(
	repositoryId: string,
	options: RepositoryRemoteUrlOptions,
): Promise<void> {
	try {
		const minted = await mintRemoteUrl(repositoryId, {
			ttlSeconds: parseTtlOption(options.ttl),
			readOnly: options.readOnly,
		});
		if (options.json) {
			console.log(JSON.stringify(minted, null, 2));
			return;
		}
		console.log("");
		console.log(`  Remote URL:  ${maskGitRemoteUrl(minted.remoteUrl)}`);
		console.log(`  Expires:     ${minted.expiresAt}`);
		console.log("");
		console.log("  The URL contains a credential and is hidden. Use --json to");
		console.log(
			"  print it, or 'ploy git remote --add' to configure a remote.",
		);
		console.log("");
	} catch (error) {
		handleError(error);
	}
}

async function confirmRepositoryName(expected: string): Promise<boolean> {
	const rl = createInterface({
		input: process.stdin,
		output: process.stdout,
	});
	try {
		const answer = await rl.question(
			`Type the repository name '${expected}' to confirm deletion: `,
		);
		return answer.trim() === expected;
	} finally {
		rl.close();
	}
}

export async function deleteRepository(
	repositoryId: string,
	options: RepositoryDeleteOptions,
): Promise<void> {
	try {
		const client = await getApiClient();
		const path = { orgId: options.org, repositoryId };
		const found = (await client.GET(
			"/orgs/{orgId}/repositories/{repositoryId}",
			{ params: { path } },
		)) as {
			data?: GetRepositoryResponse;
			error?: unknown;
			response: Response;
		};
		if (found.error || !found.data) {
			throw new ApiClientError(
				errorMessage(found.error, "Failed to load repository"),
				found.response.status,
			);
		}
		const { repository } = found.data;

		if (!options.yes) {
			if (!process.stdin.isTTY) {
				console.error(
					`Error: Deleting '${repository.name}' is irreversible. Re-run with --yes to confirm.`,
				);
				process.exit(1);
			}
			console.log("");
			console.log(
				`This permanently deletes the repository '${repository.name}' (${repository.id})`,
			);
			console.log(
				"and all of its branches and history. This cannot be undone.",
			);
			console.log("");
			if (!(await confirmRepositoryName(repository.name))) {
				console.error("Error: The name did not match. Nothing was deleted.");
				process.exit(1);
			}
		}

		const { data, error, response } = (await client.DELETE(
			"/orgs/{orgId}/repositories/{repositoryId}",
			{ params: { path }, body: { confirm: "DELETE" } },
		)) as {
			data?: DeleteRepositoryResponse;
			error?: unknown;
			response: Response;
		};
		if (error || !data) {
			throw new ApiClientError(
				errorMessage(error, "Failed to delete repository"),
				response.status,
			);
		}

		if (options.json) {
			console.log(
				JSON.stringify(
					{ id: repository.id, name: repository.name, deleted: true },
					null,
					2,
				),
			);
			return;
		}
		console.log(`Deleted repository ${repository.name} (${repository.id}).`);
	} catch (error) {
		if (error instanceof ApiClientError) {
			console.error(`Error: ${redactUrlCredentials(error.message)}`);
			if (error.status === 403) {
				console.error(
					"Only organization owners and admins can delete a repository.",
				);
			} else if (error.status === 404) {
				console.error(
					"The repository was not found. Run 'ploy api repository list --org <id>' to see available repository IDs.",
				);
			} else if (error.status === 409) {
				console.error(
					"Delete the projects that use it first with 'ploy api project delete <projectId>'.",
				);
			}
			process.exit(1);
		}
		throw error;
	}
}

export function createRepositoryCommand(): Command {
	const repository = new Command("repository")
		.alias("repo")
		.description("Manage Ploy Git repositories");

	repository
		.command("list")
		.alias("ls")
		.description("List an organization's Ploy Git repositories")
		.requiredOption("--org <id>", "Organization ID")
		.addOption(
			new Option("--provider <provider>", "Repository provider").choices([
				"ploy",
			]),
		)
		.option("--json", "Output as JSON")
		.action(async (options: RepositoryListOptions) => {
			await listRepositories(options);
		});

	repository
		.command("create <name>")
		.description("Create a Ploy Git repository")
		.requiredOption("--org <id>", "Organization ID")
		.option("--default-branch <branch>", "Production branch", "main")
		.option("--json", "Output as JSON")
		.action(async (name: string, options: RepositoryCreateOptions) => {
			await createRepository(name, options);
		});

	repository
		.command("remote-url <repositoryId>")
		.description("Mint a short-lived git remote URL")
		.option(
			"--ttl <duration>",
			"How long the URL stays valid (e.g. 1h, 24h, 30d)",
		)
		.option("--read-only", "Mint a URL that can only fetch")
		.option("--json", "Print the full URL as JSON (contains a credential)")
		.action(
			async (repositoryId: string, options: RepositoryRemoteUrlOptions) => {
				await repositoryRemoteUrl(repositoryId, options);
			},
		);

	repository
		.command("delete <repositoryId>")
		.aliases(["rm", "remove"])
		.description(
			"Delete a Ploy Git repository (organization owners and admins only, irreversible)",
		)
		.requiredOption("--org <id>", "Organization ID")
		.option("--yes", "Skip the interactive confirmation")
		.option("--json", "Output as JSON")
		.addHelpText(
			"after",
			[
				"",
				"A repository still used by a project cannot be deleted; delete the",
				"project first. Deleting a repository removes all of its branches and",
				"history. This cannot be undone.",
				"",
				"Examples:",
				"  ploy api repository delete repo123 --org org123",
				"  ploy api repository delete repo123 --org org123 --yes --json",
			].join("\n"),
		)
		.action(async (repositoryId: string, options: RepositoryDeleteOptions) => {
			await deleteRepository(repositoryId, options);
		});

	return repository;
}

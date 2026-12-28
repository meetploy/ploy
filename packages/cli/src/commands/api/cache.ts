/**
 * Cache subcommand for API
 */

import { createInterface } from "node:readline/promises";

import { Command } from "commander";

import { ApiClientError, getApiClient } from "@/lib/api-client.js";

import type { paths } from "@/lib/api/v1.js";

type CachesListResponse =
	paths["/orgs/org/{orgId}/caches"]["get"]["responses"]["200"]["content"]["application/json"];
type DeleteCacheResponse =
	paths["/orgs/org/{orgId}/caches/{cacheId}"]["delete"]["responses"]["200"]["content"]["application/json"];
type CacheResource = CachesListResponse["caches"][number];

export interface CacheListOptions {
	org: string;
	json?: boolean;
}

export interface CacheDeleteOptions {
	org: string;
	yes?: boolean;
	json?: boolean;
}

export function createCacheCommand(): Command {
	const cache = new Command("cache")
		.alias("caches")
		.description("Cache operations via the Ploy API");

	cache
		.command("list")
		.alias("ls")
		.description("List all caches in an organization")
		.requiredOption("--org <id>", "Organization ID")
		.option("--json", "Output as JSON")
		.action(async (options: CacheListOptions) => {
			await listCaches(options);
		});

	cache
		.command("delete <cache>")
		.aliases(["rm", "remove"])
		.description(
			"Delete a cache and all of its entries (organization owners and admins only, irreversible)",
		)
		.requiredOption("--org <id>", "Organization ID")
		.option("--yes", "Skip the interactive confirmation")
		.option("--json", "Output as JSON")
		.addHelpText(
			"after",
			[
				"",
				"<cache> is a cache ID, or a name that is unique in the organization.",
				"A cache a project still binds (ploy.yaml `cache`) cannot be deleted;",
				"remove the binding and redeploy, or delete the project, first. This",
				"cannot be undone.",
				"",
				"Examples:",
				"  ploy api cache delete cache123 --org org123",
				"  ploy api cache delete sessions --org org123 --yes --json",
			].join("\n"),
		)
		.action(async (cacheRef: string, options: CacheDeleteOptions) => {
			await deleteCache(cacheRef, options);
		});

	return cache;
}

async function fetchCaches(
	client: Awaited<ReturnType<typeof getApiClient>>,
	orgId: string,
): Promise<CacheResource[]> {
	// Under /projects, the project-role middleware reads "org" as a project id,
	// so use the /orgs mount.
	const { data, error, response } = (await client.GET(
		"/orgs/org/{orgId}/caches",
		{ params: { path: { orgId } } },
	)) as {
		data?: CachesListResponse;
		error?: { message?: string };
		response: Response;
	};
	if (error || !data) {
		throw new ApiClientError(
			error?.message ?? "Failed to list caches",
			response.status,
		);
	}
	return data.caches;
}

export async function listCaches(options: CacheListOptions): Promise<void> {
	try {
		const client = await getApiClient();
		const caches = await fetchCaches(client, options.org);

		if (options.json) {
			console.log(JSON.stringify(caches, null, 2));
			return;
		}
		if (caches.length === 0) {
			console.log("No caches found.");
			return;
		}

		console.log("");
		console.log("Caches");
		console.log("======");
		console.log("");
		console.log(
			"ID".padEnd(26) + "NAME".padEnd(25) + "BINDINGS".padEnd(10) + "CREATED",
		);
		console.log("-".repeat(80));
		for (const cache of caches) {
			const name = cache.name.substring(0, 23).padEnd(25);
			const created = new Date(cache.createdAt).toLocaleDateString();
			console.log(
				`${cache.id.padEnd(24)}  ${name}${String(cache.bindingsCount).padEnd(10)}${created}`,
			);
		}
		console.log("");
	} catch (error) {
		if (error instanceof ApiClientError) {
			console.error(`Error: ${error.message}`);
			process.exit(1);
		}
		throw error;
	}
}

// Accepts a cache ID or, when it is unique in the organization, its name.
async function resolveCache(
	client: Awaited<ReturnType<typeof getApiClient>>,
	orgId: string,
	cacheRef: string,
): Promise<CacheResource> {
	const caches = await fetchCaches(client, orgId);
	const byId = caches.find((candidate) => candidate.id === cacheRef);
	if (byId) {
		return byId;
	}
	const byName = caches.filter((candidate) => candidate.name === cacheRef);
	if (byName.length > 1) {
		throw new ApiClientError(
			`Several caches are named '${cacheRef}' (${byName.map((candidate) => candidate.id).join(", ")}). Pass the cache ID instead.`,
			409,
		);
	}
	if (byName.length === 0) {
		throw new ApiClientError(`Cache '${cacheRef}' not found`, 404);
	}
	return byName[0];
}

async function confirmCacheName(expected: string): Promise<boolean> {
	const rl = createInterface({
		input: process.stdin,
		output: process.stdout,
	});
	try {
		const answer = await rl.question(
			`Type the cache name '${expected}' to confirm deletion: `,
		);
		return answer.trim() === expected;
	} finally {
		rl.close();
	}
}

export async function deleteCache(
	cacheRef: string,
	options: CacheDeleteOptions,
): Promise<void> {
	try {
		const client = await getApiClient();
		const cache = await resolveCache(client, options.org, cacheRef);

		if (!options.yes) {
			if (!process.stdin.isTTY) {
				console.error(
					`Error: Deleting '${cache.name}' is irreversible. Re-run with --yes to confirm.`,
				);
				process.exit(1);
			}
			console.log("");
			console.log(
				`This permanently deletes the cache '${cache.name}' (${cache.id})`,
			);
			console.log("and all of its entries. This cannot be undone.");
			console.log("");
			if (!(await confirmCacheName(cache.name))) {
				console.error("Error: The name did not match. Nothing was deleted.");
				process.exit(1);
			}
		}

		const { data, error, response } = (await client.DELETE(
			"/orgs/org/{orgId}/caches/{cacheId}",
			{
				params: { path: { orgId: options.org, cacheId: cache.id } },
				body: { confirm: "DELETE" },
			},
		)) as {
			data?: DeleteCacheResponse;
			error?: { message?: string };
			response: Response;
		};
		if (error || !data) {
			throw new ApiClientError(
				error?.message ?? "Failed to delete cache",
				response.status,
			);
		}

		if (options.json) {
			console.log(
				JSON.stringify(
					{ id: cache.id, name: cache.name, deleted: true },
					null,
					2,
				),
			);
			return;
		}
		console.log(`Deleted cache ${cache.name} (${cache.id}).`);
	} catch (error) {
		if (error instanceof ApiClientError) {
			console.error(`Error: ${error.message}`);
			if (error.status === 403) {
				console.error(
					"Only organization owners and admins can delete a cache.",
				);
			} else if (error.status === 404) {
				console.error(
					"Run 'ploy api cache list --org <id>' to see available caches.",
				);
			}
			process.exit(1);
		}
		throw error;
	}
}

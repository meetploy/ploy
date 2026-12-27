/**
 * Organization subcommand for API
 */

import { Command } from "commander";

import { ApiClientError, getApiClient } from "@/lib/api-client.js";

import type { paths } from "@/lib/api/v1.js";

type ListOrgsResponse =
	paths["/orgs"]["get"]["responses"]["200"]["content"]["application/json"];

export interface OrgListOptions {
	json?: boolean;
}

export function createOrgCommand(): Command {
	const org = new Command("org")
		.aliases(["orgs", "organization", "organizations"])
		.description("Manage organizations via the Ploy API");

	org
		.command("list")
		.alias("ls")
		.description("List organizations you belong to (with their IDs)")
		.option("--json", "Output as JSON (useful for scripts and agents)")
		.addHelpText(
			"after",
			"\nUse an organization ID with 'ploy api project list --org <id>'.",
		)
		.action(async (options: OrgListOptions) => {
			await listOrgs(options);
		});

	const sizes = org
		.command("sandbox-sizes")
		.description(
			"Which organizations may choose sandbox machines above small (Ploy platform admins only)",
		);
	sizes
		.command("list")
		.description("List the IDs of the allowed organizations")
		.action(async () => {
			await runSandboxSizes();
		});
	for (const action of ["allow", "remove"] as const) {
		sizes
			.command(`${action} <organizationId>`)
			.description(
				action === "allow"
					? "Allow the organization; Ploy pays for its machines and does not bill the size"
					: "Stop the organization; running machines go on, stopped ones keep their files",
			)
			.requiredOption(
				"--confirm <organizationId>",
				"Confirm exact organization ID",
			)
			.action(async (organizationId: string, options: { confirm: string }) => {
				await runSandboxSizes({
					organizationId,
					allowed: action === "allow",
					confirm: options.confirm,
				});
			});
	}

	return org;
}

/** Changes the list if asked to, and prints it. */
export async function runSandboxSizes(change?: {
	organizationId: string;
	allowed: boolean;
	confirm: string;
}): Promise<void> {
	try {
		if (change && change.confirm !== change.organizationId) {
			throw new ApiClientError(
				"--confirm must match the exact organization ID",
				400,
			);
		}
		const client = await getApiClient();
		const { data, error, response } = change
			? await client.PATCH(
					"/admin/organizations/{organizationId}/sandbox-machine-types",
					{
						params: { path: { organizationId: change.organizationId } },
						body: { allowed: change.allowed },
					},
				)
			: await client.GET("/admin/sandbox-machine-types");
		if (!data) {
			throw new ApiClientError(
				(error as { message?: string } | undefined)?.message ??
					"Failed to read the sandbox sizes list",
				response.status,
			);
		}
		console.log(JSON.stringify(data, null, 2));
	} catch (error) {
		if (!(error instanceof ApiClientError)) {
			throw error;
		}
		console.error(`Error: ${error.message}`);
		process.exit(1);
	}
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

export async function listOrgs(options: OrgListOptions): Promise<void> {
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

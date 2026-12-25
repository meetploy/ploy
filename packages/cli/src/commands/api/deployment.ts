/**
 * Deployment subcommand for API
 */

import { Command } from "commander";

import {
	ApiClientError,
	getApiClient,
	type DeploymentLogsResponse,
	type DeploymentResponse,
	type DeploymentsByOrgResponse,
	type DeploymentsListResponse,
	type RetryDeploymentResponse,
} from "@/lib/api-client.js";
import { parseIntStrict } from "@/lib/cli.js";

import { fetchOrganizations } from "./org.js";

// Deployment IDs are 20 characters; print them whole so they can be passed
// straight to `deployment logs|view|retry`, which only accept the full ID.
const ID_COLUMN_WIDTH = 22;

export interface DeploymentRetryOptions {
	clearCache?: boolean;
}

export interface DeploymentListOptions {
	projectId?: string;
	branch?: string;
	limit?: number;
	json?: boolean;
}

export function createDeploymentCommand(): Command {
	const deployment = new Command("deployment")
		.alias("deploy")
		.description("Manage deployments via the Ploy API");

	deployment
		.command("retry <deploymentId>")
		.description("Retry a failed deployment")
		.option(
			"--clear-cache",
			"Build in a fresh environment instead of reusing the branch's build cache",
		)
		.addHelpText(
			"after",
			[
				"",
				"Examples:",
				"  ploy api deployment retry 00028XuGHaAbCdEfGhIj",
				"  ploy api deployment retry 00028XuGHaAbCdEfGhIj --clear-cache",
			].join("\n"),
		)
		.action(async (deploymentId: string, options: DeploymentRetryOptions) => {
			await retryDeployment(deploymentId, options);
		});

	deployment
		.command("logs <deploymentId>")
		.description("View deployment build logs")
		.option("-f, --follow", "Follow log output")
		.action(async (deploymentId: string) => {
			await viewDeploymentLogs(deploymentId);
		});

	deployment
		.command("view <deploymentId>")
		.description("View deployment details")
		.option("--branch <name>", "Filter by branch name")
		.option("--commit <sha>", "Filter by commit SHA")
		.action(async (deploymentId: string) => {
			await viewDeployment(deploymentId);
		});

	deployment
		.command("list")
		.description("List deployments (all projects, or one via --project)")
		.option("--project <id>", "Limit to a single project (default: all)")
		.option("--branch <name>", "Filter by branch name")
		.option(
			"--limit <n>",
			"Limit number of results (default: 20)",
			parseIntStrict,
		)
		.option("--json", "Output as JSON")
		.action(
			async (options: {
				project?: string;
				branch?: string;
				limit?: number;
				json?: boolean;
			}) => {
				await listDeployments({
					projectId: options.project,
					branch: options.branch,
					limit: options.limit,
					json: options.json,
				});
			},
		)
		.addHelpText(
			"after",
			[
				"",
				"Examples:",
				"  ploy api deployment list",
				"  ploy api deployment list --project proj123",
			].join("\n"),
		);

	return deployment;
}

export function printDeploymentUrls(
	deployment: Pick<DeploymentResponse["deployment"], "url" | "urls">,
	labelWidth: number,
): void {
	const print = (label: string, value: string) => {
		console.log(`  ${`${label}:`.padEnd(labelWidth)}${value}`);
	};

	if (!deployment.urls) {
		if (deployment.url) {
			print("URL", deployment.url);
		}
		return;
	}

	print("URL", deployment.urls.sha);
	print("Branch URL", deployment.urls.branch);
	if (deployment.urls.production) {
		print("Production", deployment.urls.production);
	}
	for (const domain of deployment.urls.domains) {
		print("Domain", domain);
	}
	const access = describeAccess(deployment.urls.protection);
	if (access) {
		print("Access", access);
	}
}

/** Undefined for public deployments and from servers that do not report it. */
function describeAccess(protection: string | undefined): string | undefined {
	switch (protection) {
		case "previews":
			return "Commit and branch URLs are private. They need a Ploy sign-in as a member of this organization.";
		case "all":
			return "Every URL is private and needs a Ploy sign-in as a member of this organization.";
		default:
			return undefined;
	}
}

export async function retryDeployment(
	deploymentId: string,
	options: DeploymentRetryOptions = {},
): Promise<void> {
	console.log(
		options.clearCache
			? `Retrying deployment ${deploymentId} without the build cache...`
			: `Retrying deployment ${deploymentId}...`,
	);

	try {
		const client = await getApiClient();
		const { data, error, response } = (await client.POST(
			"/deployments/{deploymentId}/retry",
			{
				params: { path: { deploymentId } },
				...(options.clearCache ? { body: { clearCache: true } } : {}),
			},
		)) as {
			data?: RetryDeploymentResponse;
			error?: { message?: string };
			response: Response;
		};

		if (error || !data) {
			throw new ApiClientError(
				error?.message ?? "Failed to retry deployment",
				response.status,
			);
		}
		const retryResult = data;
		console.log("");
		console.log("Deployment retry initiated successfully");
		console.log("");
		console.log(`  New Deployment ID: ${retryResult.newDeploymentId}`);
		console.log(`  Message: ${retryResult.message}`);
	} catch (error) {
		if (error instanceof ApiClientError) {
			console.error(`Error: ${error.message}`);
			if (error.status === 404) {
				console.error("The deployment was not found. Check the deployment ID.");
			} else if (error.status === 400) {
				console.error(
					"The deployment cannot be retried (may not be in a failed state).",
				);
			}
		} else {
			throw error;
		}
		process.exit(1);
	}
}

// TODO: support streaming deployment logs with --follow
export async function viewDeploymentLogs(deploymentId: string): Promise<void> {
	console.log(`Fetching logs for deployment ${deploymentId}...`);
	console.log("");

	try {
		const client = await getApiClient();
		const { data, error, response } = (await client.GET(
			"/deployments/{deploymentId}/logs",
			{
				params: { path: { deploymentId } },
			},
		)) as {
			data?: DeploymentLogsResponse;
			error?: { message?: string };
			response: Response;
		};

		if (error || !data) {
			throw new ApiClientError(
				error?.message ?? "Failed to fetch logs",
				response.status,
			);
		}

		const logsResult = data;
		if (!logsResult.logs || logsResult.logs.length === 0) {
			console.log("No logs available for this deployment.");
			return;
		}

		for (const log of logsResult.logs) {
			const timestamp = new Date(log.createdAt).toLocaleTimeString();
			const level = log.level.toUpperCase().padEnd(5);
			const prefix = log.command ? `[${log.command}] ` : "";
			console.log(`${timestamp} ${level} ${prefix}${log.message}`);
		}
	} catch (error) {
		if (error instanceof ApiClientError) {
			console.error(`Error: ${error.message}`);
			if (error.status === 404) {
				console.error("The deployment was not found. Check the deployment ID.");
			}
		} else {
			throw error;
		}
		process.exit(1);
	}
}

export async function viewDeployment(deploymentId: string): Promise<void> {
	try {
		const client = await getApiClient();
		const { data, error, response } = (await client.GET(
			"/deployments/{deploymentId}",
			{
				params: { path: { deploymentId } },
			},
		)) as {
			data?: DeploymentResponse;
			error?: { message?: string };
			response: Response;
		};

		if (error || !data) {
			throw new ApiClientError(
				error?.message ?? "Failed to fetch deployment",
				response.status,
			);
		}

		const deployment = data.deployment;

		console.log("");
		console.log("Deployment Details");
		console.log("==================");
		console.log("");
		console.log(`  ID:          ${deployment.id}`);
		console.log(`  Status:      ${formatStatus(deployment.status)}`);
		if (deployment.project) {
			console.log(`  Project:     ${deployment.project.name}`);
		}
		if (deployment.repository) {
			console.log(`  Repository:  ${deployment.repository.fullName}`);
		}
		if (deployment.branch) {
			console.log(`  Branch:      ${deployment.branch}`);
		}
		if (deployment.commitSha) {
			const commitDisplay =
				deployment.commitSha.length >= 8
					? deployment.commitSha.substring(0, 8)
					: deployment.commitSha;
			console.log(`  Commit:      ${commitDisplay}`);
		}
		if (deployment.commitMessage) {
			console.log(`  Message:     ${deployment.commitMessage}`);
		}
		printDeploymentUrls(deployment, 13);
		console.log(
			`  Created:     ${new Date(deployment.createdAt).toLocaleString()}`,
		);
		console.log(
			`  Updated:     ${new Date(deployment.updatedAt).toLocaleString()}`,
		);
		console.log("");
	} catch (error) {
		if (error instanceof ApiClientError) {
			console.error(`Error: ${error.message}`);
			if (error.status === 404) {
				console.error("The deployment was not found. Check the deployment ID.");
			}
		} else {
			throw error;
		}
		process.exit(1);
	}
}

type OrgDeployment = DeploymentsByOrgResponse["deployments"][number] & {
	organizationName?: string;
};

async function fetchDeploymentsForOrg(
	orgId: string,
	orgName: string,
	options: DeploymentListOptions,
): Promise<OrgDeployment[]> {
	const client = await getApiClient();
	const { data, error, response } = (await client.GET(
		"/deployments/by-org/{orgId}",
		{
			params: {
				path: { orgId },
				query: {
					branch: options.branch,
					limit: (options.limit ?? 20).toString(),
				},
			},
		},
	)) as {
		data?: DeploymentsByOrgResponse;
		error?: { message?: string };
		response: Response;
	};

	if (error || !data) {
		throw new ApiClientError(
			error?.message ?? "Failed to list deployments",
			response.status,
		);
	}

	return data.deployments.map((deployment) => ({
		...deployment,
		organizationName: orgName,
	}));
}

async function listAllDeployments(
	options: DeploymentListOptions,
): Promise<void> {
	try {
		const organizations = await fetchOrganizations();
		const deployments: OrgDeployment[] = [];
		for (const org of organizations) {
			const orgDeployments = await fetchDeploymentsForOrg(
				org.id,
				org.name,
				options,
			);
			deployments.push(...orgDeployments);
		}

		deployments.sort(
			(a, b) =>
				new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
		);
		const limited = deployments.slice(0, options.limit ?? 20);

		if (options.json) {
			console.log(JSON.stringify(limited, null, 2));
			return;
		}

		if (limited.length === 0) {
			console.log("No deployments found.");
			return;
		}

		console.log("");
		console.log("Deployments");
		console.log("===========");
		console.log("");
		console.log(
			"ID".padEnd(ID_COLUMN_WIDTH) +
				"STATUS".padEnd(12) +
				"PROJECT".padEnd(22) +
				"BRANCH".padEnd(20) +
				"COMMIT".padEnd(10) +
				"CREATED",
		);
		console.log("-".repeat(100));

		for (const d of limited) {
			const id = d.id.padEnd(ID_COLUMN_WIDTH);
			const status = d.status.padEnd(12);
			const project = d.project.name.substring(0, 20).padEnd(22);
			const branch = (d.branch ?? "-").substring(0, 18).padEnd(20);
			const commit = d.commitSha
				? d.commitSha.substring(0, Math.min(8, d.commitSha.length))
				: "-";
			const created = new Date(d.createdAt).toLocaleDateString();

			console.log(
				`${id}${status}${project}${branch}${commit.padEnd(10)}${created}`,
			);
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

export async function listDeployments(
	options: DeploymentListOptions,
): Promise<void> {
	if (!options.projectId) {
		await listAllDeployments(options);
		return;
	}

	try {
		const client = await getApiClient();
		const { data, error, response } = (await client.GET("/deployments", {
			params: {
				query: {
					projectId: options.projectId,
					branch: options.branch,
					limit: options.limit?.toString() ?? "20",
				},
			},
		})) as {
			data?: DeploymentsListResponse;
			error?: { message?: string };
			response: Response;
		};

		if (error || !data) {
			throw new ApiClientError(
				error?.message ?? "Failed to list deployments",
				response.status,
			);
		}

		const deployments = data.deployments;

		if (options.json) {
			console.log(JSON.stringify(deployments ?? [], null, 2));
			return;
		}

		if (!deployments || deployments.length === 0) {
			console.log("No deployments found.");
			return;
		}

		console.log("");
		console.log("Deployments");
		console.log("===========");
		console.log("");

		// Table header
		console.log(
			"ID".padEnd(ID_COLUMN_WIDTH) +
				"STATUS".padEnd(12) +
				"BRANCH".padEnd(20) +
				"COMMIT".padEnd(10) +
				"CREATED",
		);
		console.log("-".repeat(80));

		for (const d of deployments) {
			const id = d.id.padEnd(ID_COLUMN_WIDTH);
			const status = d.status.padEnd(12);
			const branchSource = d.branch ?? "-";
			const branch = branchSource
				.substring(0, Math.min(18, branchSource.length))
				.padEnd(20);
			const commit = d.commitSha
				? d.commitSha.substring(0, Math.min(8, d.commitSha.length))
				: "-";
			const created = new Date(d.createdAt).toLocaleDateString();

			console.log(`${id}${status}${branch}${commit.padEnd(10)}${created}`);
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

function formatStatus(status: string): string {
	// Avoid emitting ANSI color codes when stdout is not a TTY (e.g., when piped)
	if (!process.stdout.isTTY) {
		return status;
	}

	const statusColors: Record<string, string> = {
		success: "\x1b[32msuccess\x1b[0m", // green
		failure: "\x1b[31mfailure\x1b[0m", // red
		pending: "\x1b[33mpending\x1b[0m", // yellow
		building: "\x1b[34mbuilding\x1b[0m", // blue
		syncing: "\x1b[36msyncing\x1b[0m", // cyan
		uploading: "\x1b[36muploading\x1b[0m", // cyan
		timeout: "\x1b[31mtimeout\x1b[0m", // red
	};

	return statusColors[status] || status;
}

/**
 * Deployment subcommand for API
 *
 * Actions:
 *   retry <id>   Retry a failed deployment
 *   logs <id>    View deployment build logs
 *   view <id>    View deployment details (supports --branch, --commit options)
 */

import {
	ApiClientError,
	getApiClient,
	type DeploymentLogsResponse,
	type DeploymentResponse,
	type DeploymentsByOrgResponse,
	type DeploymentsListResponse,
	type RetryDeploymentResponse,
} from "@/lib/api-client.js";

import { fetchOrganizations } from "./org.js";

export interface DeploymentCommandOptions {
	action?: string;
	deploymentId?: string;
	branch?: string;
	commitSha?: string;
	projectId?: string;
	follow?: boolean;
	limit?: number;
	json?: boolean;
}

export function printDeploymentHelp() {
	console.log("Usage: ploy api deployment <action> [options]");
	console.log("");
	console.log("Manage deployments via the Ploy API");
	console.log("");
	console.log("Actions:");
	console.log("  retry <id>   Retry a failed deployment");
	console.log("  logs <id>    View deployment build logs");
	console.log("  view <id>    View deployment details");
	console.log(
		"  list         List deployments (all projects, or one via --project)",
	);
	console.log("");
	console.log("Options:");
	console.log("  --branch <name>     Filter by branch name (for view/list)");
	console.log("  --commit <sha>      Filter by commit SHA (for view)");
	console.log(
		"  --project <id>      Limit 'list' to a single project (default: all)",
	);
	console.log("  --limit <n>         Limit number of results (default: 20)");
	console.log("  --json              Output as JSON (for list)");
	console.log("  -h, --help          Show this help message");
	console.log("");
	console.log("Examples:");
	console.log("  ploy api deployment retry abc123");
	console.log("  ploy api deployment logs abc123");
	console.log("  ploy api deployment view abc123");
	console.log("  ploy api deployment view abc123 --branch main");
	console.log("  ploy api deployment list");
	console.log("  ploy api deployment list --project proj123");
}

export function parseDeploymentArgs(args: string[]): DeploymentCommandOptions {
	const options: DeploymentCommandOptions = {};

	if (args.length === 0 || args[0] === "-h" || args[0] === "--help") {
		printDeploymentHelp();
		process.exit(0);
	}

	// First positional arg is the action
	options.action = args[0];

	// Second positional arg is usually the deployment ID (except for 'list')
	if (args[1] && !args[1].startsWith("-")) {
		options.deploymentId = args[1];
	}

	// Parse remaining flags
	for (let i = 1; i < args.length; i++) {
		const arg = args[i];

		if (arg === "--branch") {
			const nextArg = args[i + 1];
			if (!nextArg || nextArg.startsWith("-")) {
				console.error("Error: --branch requires a value");
				process.exit(1);
			}
			options.branch = nextArg;
			i++;
		} else if (arg === "--commit") {
			const nextArg = args[i + 1];
			if (!nextArg || nextArg.startsWith("-")) {
				console.error("Error: --commit requires a value");
				process.exit(1);
			}
			options.commitSha = nextArg;
			i++;
		} else if (arg === "--project") {
			const nextArg = args[i + 1];
			if (!nextArg || nextArg.startsWith("-")) {
				console.error("Error: --project requires a value");
				process.exit(1);
			}
			options.projectId = nextArg;
			i++;
		} else if (arg === "--limit") {
			const nextArg = args[i + 1];
			if (!nextArg || nextArg.startsWith("-")) {
				console.error("Error: --limit requires a number");
				process.exit(1);
			}
			const limit = parseInt(nextArg, 10);
			if (Number.isNaN(limit)) {
				console.error("Error: --limit requires a valid number");
				process.exit(1);
			}
			options.limit = limit;
			i++;
		} else if (arg === "-f" || arg === "--follow") {
			options.follow = true;
		} else if (arg === "--json") {
			options.json = true;
		} else if (arg === "-h" || arg === "--help") {
			printDeploymentHelp();
			process.exit(0);
		}
	}

	return options;
}

async function retryDeployment(deploymentId: string): Promise<void> {
	console.log(`Retrying deployment ${deploymentId}...`);

	try {
		const client = await getApiClient();
		const { data, error, response } = (await client.POST(
			"/deployments/{deploymentId}/retry",
			{
				params: { path: { deploymentId } },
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

async function viewDeploymentLogs(
	deploymentId: string,
	// TODO: use options.follow to support streaming deployment logs
	_options: DeploymentCommandOptions,
): Promise<void> {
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

async function viewDeployment(
	deploymentId: string,
	_options: DeploymentCommandOptions,
): Promise<void> {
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
		if (deployment.url) {
			console.log(`  URL:         ${deployment.url}`);
		}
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
	options: DeploymentCommandOptions,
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
	options: DeploymentCommandOptions,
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
			"ID".padEnd(12) +
				"STATUS".padEnd(12) +
				"PROJECT".padEnd(22) +
				"BRANCH".padEnd(20) +
				"COMMIT".padEnd(10) +
				"CREATED",
		);
		console.log("-".repeat(90));

		for (const d of limited) {
			const id = d.id.substring(0, Math.min(10, d.id.length)).padEnd(12);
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

async function listDeployments(
	options: DeploymentCommandOptions,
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
			"ID".padEnd(12) +
				"STATUS".padEnd(12) +
				"BRANCH".padEnd(20) +
				"COMMIT".padEnd(10) +
				"CREATED",
		);
		console.log("-".repeat(70));

		for (const d of deployments) {
			const id = d.id.substring(0, Math.min(10, d.id.length));
			const status = d.status.padEnd(10);
			const branchSource = d.branch ?? "-";
			const branch = branchSource
				.substring(0, Math.min(18, branchSource.length))
				.padEnd(20);
			const commit = d.commitSha
				? d.commitSha.substring(0, Math.min(8, d.commitSha.length))
				: "-";
			const created = new Date(d.createdAt).toLocaleDateString();

			console.log(`${id}  ${status}  ${branch}${commit.padEnd(10)}${created}`);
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

export async function deploymentCommand(
	options: DeploymentCommandOptions,
): Promise<void> {
	const { action, deploymentId } = options;

	if (!action) {
		printDeploymentHelp();
		process.exit(1);
	}

	switch (action) {
		case "retry":
			if (!deploymentId) {
				console.error("Error: Deployment ID is required");
				console.error("");
				console.error("Usage: ploy api deployment retry <deployment-id>");
				process.exit(1);
			}
			await retryDeployment(deploymentId);
			break;

		case "logs":
			if (!deploymentId) {
				console.error("Error: Deployment ID is required");
				console.error("");
				console.error("Usage: ploy api deployment logs <deployment-id>");
				process.exit(1);
			}
			await viewDeploymentLogs(deploymentId, options);
			break;

		case "view":
			if (!deploymentId) {
				console.error("Error: Deployment ID is required");
				console.error("");
				console.error("Usage: ploy api deployment view <deployment-id>");
				process.exit(1);
			}
			await viewDeployment(deploymentId, options);
			break;

		case "list":
			await listDeployments(options);
			break;

		case "-h":
		case "--help":
			printDeploymentHelp();
			process.exit(0);
			break;

		default:
			console.error(`Unknown action: ${action}`);
			console.error("");
			console.error("Available actions: retry, logs, view, list");
			console.error("");
			console.error("Run 'ploy api deployment --help' for more information");
			process.exit(1);
	}
}

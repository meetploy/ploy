/**
 * Deploy Command - Main entry point for deployment
 *
 * Usage: ploy deploy [options]
 *
 * This command handles the full deployment flow:
 * 1. Check if user is authenticated
 * 2. Detect if current directory is a git repository
 * 3. Check if project is already linked to Ploy
 * 4. If not linked:
 *    - Check if repo exists on GitHub with proper permissions
 *    - Create a new project on Ploy (which creates the GitHub repo if needed)
 *    - Link the local project to Ploy
 * 5. If linked: push changes and trigger deployment
 * 6. Monitor deployment status
 */

import { getAuthToken } from "@/lib/config.js";

import {
	selectOrganization,
	selectRepository,
	createProject,
	triggerDeployment,
	getDeploymentStatus,
	linkExistingProject,
} from "./api.js";
import {
	getGitRemoteUrl,
	getGitBranch,
	isGitRepository,
	hasUncommittedChanges,
	pushToRemote,
	parseGitHubUrl,
} from "./git-utils.js";
import { readProjectConfig, writeProjectConfig } from "./project-config.js";

export interface DeployCommandOptions {
	ref?: string;
	skipPush?: boolean;
	noMonitor?: boolean;
	verbose?: boolean;
}

export function printDeployHelp() {
	console.log("Usage: ploy deploy [options]");
	console.log("");
	console.log("Deploy your project to Ploy");
	console.log("");
	console.log("Options:");
	console.log(
		"  --ref <ref>       Git ref to deploy (branch, tag, or commit SHA)",
	);
	console.log(
		"  --skip-push       Skip pushing to remote (deploy existing remote state)",
	);
	console.log("  --no-monitor      Don't wait for deployment to complete");
	console.log("  -v, --verbose     Show verbose output");
	console.log("  -h, --help        Show this help message");
	console.log("");
	console.log("This command will:");
	console.log(
		"  1. Check if you're authenticated (run 'ploy auth login' if not)",
	);
	console.log("  2. Detect your git repository and remote");
	console.log("  3. Link your project to Ploy if not already linked");
	console.log("  4. Push your changes and trigger a deployment");
	console.log("  5. Monitor the deployment status until completion");
	console.log("");
	console.log("First time setup:");
	console.log("  If this is a new project, you'll be guided through:");
	console.log("  - Selecting an organization");
	console.log("  - Connecting to or creating a GitHub repository");
	console.log("  - Creating a Ploy project");
	console.log("");
	console.log("Examples:");
	console.log("  ploy deploy                    Deploy current branch");
	console.log("  ploy deploy --ref main         Deploy the main branch");
	console.log("  ploy deploy --skip-push        Deploy without pushing first");
	console.log(
		"  ploy deploy --no-monitor       Start deployment without waiting",
	);
}

export function parseDeployArgs(args: string[]): DeployCommandOptions {
	const options: DeployCommandOptions = {};

	for (let i = 0; i < args.length; i++) {
		const arg = args[i];

		if (arg === "--ref") {
			const nextArg = args[i + 1];
			if (!nextArg || nextArg.startsWith("-")) {
				console.error("Error: --ref requires a value");
				process.exit(1);
			}
			options.ref = nextArg;
			i++;
		} else if (arg === "--skip-push") {
			options.skipPush = true;
		} else if (arg === "--no-monitor") {
			options.noMonitor = true;
		} else if (arg === "-v" || arg === "--verbose") {
			options.verbose = true;
		} else if (arg === "-h" || arg === "--help") {
			printDeployHelp();
			process.exit(0);
		}
	}

	return options;
}

async function checkAuth(): Promise<void> {
	const token = await getAuthToken();
	if (!token) {
		console.error("Error: Not authenticated");
		console.error("");
		console.error("Please authenticate first by running:");
		console.error("  ploy auth login");
		process.exit(1);
	}
}

async function ensureGitRepo(projectDir: string): Promise<{
	remoteUrl: string;
	branch: string;
	owner: string;
	repo: string;
}> {
	if (!isGitRepository(projectDir)) {
		console.error("Error: Not a git repository");
		console.error("");
		console.error("Please initialize a git repository first:");
		console.error("  git init");
		console.error("  git add .");
		console.error('  git commit -m "Initial commit"');
		process.exit(1);
	}

	const remoteUrl = getGitRemoteUrl(projectDir);
	if (!remoteUrl) {
		console.error("Error: No git remote found");
		console.error("");
		console.error("Please add a GitHub remote:");
		console.error(
			"  git remote add origin https://github.com/your-username/your-repo.git",
		);
		console.error("");
		console.error("Or connect a repository via the Ploy dashboard:");
		console.error("  https://app.meetploy.com");
		process.exit(1);
	}

	const parsed = parseGitHubUrl(remoteUrl);
	if (!parsed) {
		console.error("Error: Remote is not a GitHub repository");
		console.error("");
		console.error("Ploy currently only supports GitHub repositories.");
		console.error(`  Current remote: ${remoteUrl}`);
		process.exit(1);
	}

	const branch = getGitBranch(projectDir);

	return {
		remoteUrl,
		branch,
		owner: parsed.owner,
		repo: parsed.repo,
	};
}

function formatDuration(ms: number): string {
	const seconds = Math.floor(ms / 1000);
	if (seconds < 60) {
		return `${seconds}s`;
	}
	const minutes = Math.floor(seconds / 60);
	const remainingSeconds = seconds % 60;
	return `${minutes}m ${remainingSeconds}s`;
}

async function monitorDeployment(
	projectId: string,
	deploymentId: string,
	_verbose: boolean,
): Promise<void> {
	const startTime = Date.now();
	const spinnerFrames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
	let spinnerIndex = 0;
	let lastStatus = "";

	const statusMessages: Record<string, string> = {
		pending: "Waiting for build to start...",
		syncing: "Syncing repository...",
		building: "Building project...",
		uploading: "Uploading deployment...",
		success: "Deployment successful!",
		failure: "Deployment failed",
		timeout: "Deployment timed out",
	};

	process.stdout.write("\n");

	while (true) {
		const deployment = await getDeploymentStatus(deploymentId);
		const status = deployment.status;
		const elapsed = formatDuration(Date.now() - startTime);

		if (status !== lastStatus) {
			if (lastStatus) {
				// Clear the spinner line
				process.stdout.write("\r\x1b[K");
			}
			lastStatus = status;
		}

		const spinner = spinnerFrames[spinnerIndex % spinnerFrames.length];
		spinnerIndex++;

		const message = statusMessages[status] || `Status: ${status}`;

		if (status === "success") {
			process.stdout.write("\r\x1b[K");
			console.log(`\x1b[32m✓\x1b[0m ${message} (${elapsed})`);
			console.log("");
			if (deployment.url) {
				console.log(`  URL: https://${deployment.url}.ploy.app`);
			}
			console.log(`  Deployment ID: ${deploymentId}`);
			console.log("");
			break;
		} else if (status === "failure" || status === "timeout") {
			process.stdout.write("\r\x1b[K");
			console.log(`\x1b[31m✗\x1b[0m ${message} (${elapsed})`);
			console.log("");
			console.log("View logs with:");
			console.log(`  ploy api deployment logs ${deploymentId}`);
			console.log("");
			process.exit(1);
		} else {
			process.stdout.write(`\r${spinner} ${message} (${elapsed})`);
		}

		await new Promise((resolve) => {
			setTimeout(resolve, 1000);
		});
	}
}

export async function deployCommand(
	options: DeployCommandOptions,
): Promise<void> {
	const projectDir = process.cwd();
	const verbose = options.verbose ?? false;

	// Step 1: Check authentication
	if (verbose) {
		console.log("Checking authentication...");
	}
	await checkAuth();

	// Step 2: Ensure we're in a git repo with a remote
	if (verbose) {
		console.log("Checking git repository...");
	}
	const gitInfo = await ensureGitRepo(projectDir);

	// Step 3: Check if project is already linked
	let projectConfig = await readProjectConfig(projectDir);

	if (projectConfig) {
		console.log(`Deploying project: ${projectConfig.projectName}`);
		console.log(`  Organization: ${projectConfig.organizationId}`);
		console.log(`  Repository: ${gitInfo.owner}/${gitInfo.repo}`);
	} else {
		// Project not linked - need to set up
		console.log("Project not linked to Ploy. Setting up...");
		console.log("");

		// Try to find existing project by repository
		const existingProject = await linkExistingProject(
			gitInfo.owner,
			gitInfo.repo,
		);

		if (existingProject) {
			console.log(`Found existing project: ${existingProject.name}`);
			projectConfig = {
				projectId: existingProject.id,
				projectName: existingProject.name,
				organizationId: existingProject.organizationId,
				repositoryFullName: `${gitInfo.owner}/${gitInfo.repo}`,
			};
			await writeProjectConfig(projectDir, projectConfig);
			console.log("Project linked successfully!");
			console.log("");
		} else {
			// Need to create a new project
			console.log("No existing project found for this repository.");
			console.log("");

			// Select organization
			const org = await selectOrganization();
			console.log(`Using organization: ${org.name}`);
			console.log("");

			// Select or confirm repository
			const repository = await selectRepository(
				org.id,
				gitInfo.owner,
				gitInfo.repo,
			);
			console.log(`Using repository: ${repository.fullName}`);
			console.log("");

			// Create project
			const project = await createProject(
				org.id,
				repository.githubId.toString(),
				repository.name,
			);

			projectConfig = {
				projectId: project.id,
				projectName: project.name,
				organizationId: org.id,
				repositoryFullName: repository.fullName,
			};
			await writeProjectConfig(projectDir, projectConfig);

			console.log(`Project created: ${project.name}`);
			console.log(
				`  Deployment URL: https://${project.deploymentUrl}.ploy.app`,
			);
			console.log("");
		}
	}

	// Step 4: Check for uncommitted changes
	if (hasUncommittedChanges(projectDir)) {
		console.log("\x1b[33mWarning:\x1b[0m You have uncommitted changes.");
		console.log("Only committed and pushed changes will be deployed.");
		console.log("");
	}

	// Step 5: Push to remote (unless skipped)
	const ref = options.ref || gitInfo.branch;
	if (!options.skipPush) {
		console.log(`Pushing to ${gitInfo.owner}/${gitInfo.repo}...`);
		try {
			pushToRemote(projectDir, ref);
			console.log("Push successful.");
			console.log("");
		} catch {
			console.error(
				"Failed to push to remote. Deploying existing remote state.",
			);
			console.log("");
		}
	}

	// Step 6: Trigger deployment
	console.log(`Triggering deployment for ref: ${ref}`);
	const deployment = await triggerDeployment(projectConfig.projectId, ref);

	if (!deployment.isNewDeployment) {
		console.log("Deployment already in progress for this ref.");
	}

	console.log(`Deployment started: ${deployment.id}`);

	// Step 7: Monitor deployment (unless skipped)
	if (!options.noMonitor) {
		await monitorDeployment(projectConfig.projectId, deployment.id, verbose);
	} else {
		console.log("");
		console.log("Deployment started. Monitor with:");
		console.log(`  ploy api deployment view ${deployment.id}`);
		console.log(`  ploy api deployment logs ${deployment.id}`);
	}
}

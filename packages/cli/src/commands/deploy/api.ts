/**
 * API Functions for Deploy Command
 *
 * Handles all API interactions for the deploy flow
 */

import * as readline from "node:readline";

import { ApiClientError, getApiClient } from "@/lib/api-client.js";

export interface Organization {
	id: string;
	name: string;
	plan: string;
}

export interface Repository {
	githubId: number;
	name: string;
	fullName: string;
	description: string | null;
	private: boolean;
	defaultBranch: string;
}

export interface Project {
	id: string;
	name: string;
	organizationId: string;
	repositoryId: string | null;
	deploymentUrl: string;
	status: string;
}

export interface DeploymentInfo {
	id: string;
	status: string;
	commitSha: string;
	branch: string;
	commitMessage: string | null;
	url: string;
	isNewDeployment: boolean;
}

// Type for API responses to work around strict typing
interface AnyApiResponse {
	data?: any;
	error?: any;
	response: Response;
}

/**
 * Prompt user to select from a list of options
 */
async function promptSelect<T extends { id: string; name: string }>(
	message: string,
	options: T[],
): Promise<T> {
	if (options.length === 0) {
		throw new Error("No options available");
	}

	if (options.length === 1) {
		return options[0];
	}

	const rl = readline.createInterface({
		input: process.stdin,
		output: process.stdout,
	});

	console.log(message);
	options.forEach((opt, i) => {
		console.log(`  ${i + 1}. ${opt.name}`);
	});

	return await new Promise((resolve, reject) => {
		rl.question(`Select (1-${options.length}): `, (answer) => {
			rl.close();
			const index = parseInt(answer.trim(), 10) - 1;
			if (index >= 0 && index < options.length) {
				resolve(options[index]);
			} else {
				reject(new Error("Invalid selection"));
			}
		});
	});
}

/**
 * Get the user's organizations
 */
export async function getOrganizations(): Promise<Organization[]> {
	const client = await getApiClient();

	// Organizations endpoint - using 'as any' because it may not be in generated types
	const result = (await (client as any).GET(
		"/organizations/",
	)) as AnyApiResponse;
	const { data, error, response } = result;

	if (error || !data) {
		throw new ApiClientError(
			error?.message || "Failed to fetch organizations",
			response?.status || 500,
		);
	}

	return data.organizations.map((org: any) => ({
		id: org.id,
		name: org.name,
		plan: org.plan,
	}));
}

/**
 * Select an organization (prompts user if multiple)
 */
export async function selectOrganization(): Promise<Organization> {
	const organizations = await getOrganizations();

	if (organizations.length === 0) {
		console.error("Error: No organizations found");
		console.error("");
		console.error("Please create an organization at:");
		console.error("  https://app.meetploy.com");
		process.exit(1);
	}

	if (organizations.length === 1) {
		return organizations[0];
	}

	return await promptSelect("Select an organization:", organizations);
}

/**
 * Get GitHub repositories for the authenticated user
 */
export async function getGitHubRepositories(
	search?: string,
): Promise<Repository[]> {
	const client = await getApiClient();

	const params: any = {
		params: {
			query: {
				per_page: "100",
				source: "github",
				...(search ? { search } : {}),
			},
		},
	};

	const result = (await (client as any).GET(
		"/github/repositories",
		params,
	)) as AnyApiResponse;
	const { data, error, response } = result;

	if (error || !data) {
		throw new ApiClientError(
			error?.message || "Failed to fetch repositories",
			response?.status || 500,
		);
	}

	return data.repositories.map((repo: any) => ({
		githubId: repo.id,
		name: repo.name,
		fullName: repo.full_name,
		description: repo.description,
		private: repo.private,
		defaultBranch: repo.default_branch,
	}));
}

/**
 * Create a new GitHub repository via Ploy API
 */
export async function createGitHubRepository(
	name: string,
	description?: string,
	isPrivate = false,
	template?: "nextjs" | "worker",
): Promise<Repository> {
	const client = await getApiClient();

	const body: any = {
		name,
		private: isPrivate,
	};

	if (description) {
		body.description = description;
	}

	if (template) {
		body.template = template;
	}

	const result = (await (client as any).POST("/github/repositories", {
		body,
	})) as AnyApiResponse;
	const { data, error, response } = result;

	if (error || !data) {
		throw new ApiClientError(
			error?.message || "Failed to create repository",
			response?.status || 500,
		);
	}

	return {
		githubId: data.githubId,
		name: data.name,
		fullName: data.fullName,
		description: data.description,
		private: data.private,
		defaultBranch: data.defaultBranch,
	};
}

/**
 * Select or verify a repository
 * If owner/repo match a known repository, return it
 * Otherwise, list available repositories
 */
export async function selectRepository(
	organizationId: string,
	owner: string,
	repo: string,
): Promise<Repository> {
	// Try to find the repository by name
	const repositories = await getGitHubRepositories(`${owner}/${repo}`);

	const exactMatch = repositories.find(
		(r) => r.fullName.toLowerCase() === `${owner}/${repo}`.toLowerCase(),
	);

	if (exactMatch) {
		return exactMatch;
	}

	// Repository not found in user's GitHub account
	console.error(
		`Error: Repository '${owner}/${repo}' not found in your GitHub account`,
	);
	console.error("");
	console.error("Make sure you have:");
	console.error("  1. Connected your GitHub account to Ploy");
	console.error("  2. Access to the repository");
	console.error("");
	console.error("Visit the dashboard to connect your GitHub account:");
	console.error("  https://app.meetploy.com/settings");
	process.exit(1);
}

/**
 * Create a new Ploy project
 */
export async function createProject(
	organizationId: string,
	repositoryId: string,
	name: string,
): Promise<Project> {
	const client = await getApiClient();

	const result = (await client.POST("/projects", {
		body: {
			organizationId,
			repositoryId,
			name,
		},
	})) as AnyApiResponse;
	const { data, error, response } = result;

	if (error || !data) {
		throw new ApiClientError(
			error?.message || "Failed to create project",
			response?.status || 500,
		);
	}

	const project = data.project;
	return {
		id: project.id,
		name: project.name,
		organizationId: project.organizationId,
		repositoryId: project.repositoryId,
		deploymentUrl: project.deploymentUrl,
		status: project.status,
	};
}

/**
 * Get projects for an organization
 */
export async function getOrganizationProjects(
	organizationId: string,
): Promise<Project[]> {
	const client = await getApiClient();

	const result = (await (client as any).GET("/organizations/{id}/projects", {
		params: {
			path: { id: organizationId },
		},
	})) as AnyApiResponse;
	const { data, error, response } = result;

	if (error || !data) {
		throw new ApiClientError(
			error?.message || "Failed to fetch projects",
			response?.status || 500,
		);
	}

	return data.projects.map((project: any) => ({
		id: project.id,
		name: project.name,
		organizationId: project.organizationId,
		repositoryId: project.repositoryId,
		deploymentUrl: project.deploymentUrl,
		status: project.status,
	}));
}

/**
 * Try to find an existing project linked to a repository
 */
export async function linkExistingProject(
	owner: string,
	repo: string,
): Promise<Project | null> {
	try {
		const organizations = await getOrganizations();

		for (const org of organizations) {
			const projects = await getOrganizationProjects(org.id);

			// Check if any project is linked to this repository
			for (const project of projects) {
				// We need to fetch repository details to check
				if (project.repositoryId) {
					try {
						const client = await getApiClient();
						const result = (await (client as any).GET(
							"/repositories/{repositoryId}",
							{
								params: {
									path: { repositoryId: project.repositoryId },
								},
							},
						)) as AnyApiResponse;
						const { data } = result;

						if (data) {
							const repoData = data.repository;
							if (
								repoData.fullName?.toLowerCase() ===
								`${owner}/${repo}`.toLowerCase()
							) {
								return project;
							}
						}
					} catch {
						// Ignore errors fetching repository details
					}
				}
			}
		}

		return null;
	} catch {
		return null;
	}
}

/**
 * Trigger a deployment for a project
 */
export async function triggerDeployment(
	projectId: string,
	ref: string,
): Promise<DeploymentInfo> {
	const client = await getApiClient();

	const result = (await client.POST("/projects/{id}/deploy", {
		params: {
			path: { id: projectId },
		},
		body: {
			ref,
		},
	})) as AnyApiResponse;
	const { data, error, response } = result;

	if (error || !data) {
		throw new ApiClientError(
			error?.message || "Failed to trigger deployment",
			response?.status || 500,
		);
	}

	return {
		id: data.deployment.id,
		status: data.deployment.status,
		commitSha: data.deployment.commitSha,
		branch: data.deployment.branch,
		commitMessage: data.deployment.commitMessage,
		url: data.deployment.url,
		isNewDeployment: data.isNewDeployment,
	};
}

/**
 * Get deployment status
 */
export async function getDeploymentStatus(
	deploymentId: string,
): Promise<DeploymentInfo> {
	const client = await getApiClient();

	const result = (await client.GET("/deployments/{deploymentId}", {
		params: {
			path: { deploymentId },
		},
	})) as AnyApiResponse;
	const { data, error, response } = result;

	if (error || !data) {
		throw new ApiClientError(
			error?.message || "Failed to fetch deployment status",
			response?.status || 500,
		);
	}

	const deployment = data.deployment;
	return {
		id: deployment.id,
		status: deployment.status,
		commitSha: deployment.commitSha,
		branch: deployment.branch,
		commitMessage: deployment.commitMessage,
		url: deployment.url,
		isNewDeployment: true,
	};
}

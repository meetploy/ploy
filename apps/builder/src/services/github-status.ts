import { Octokit } from "@octokit/rest";

import { and, db, DeploymentStatus, desc, eq, tables } from "@meetploy/db";
import { logger } from "@meetploy/logger";
import { getUiUrl } from "@meetploy/shared";
import { createOrUpdateConsolidatedPrComment } from "@meetploy/tools";

import type { ProjectDeploymentInfo } from "@meetploy/tools";

export function createOctokit(auth: string): Octokit {
	return new Octokit({
		auth,
		log: {
			debug: () => {},
			info: () => {},
			warn: (message: string) => {
				logger.warn(message);
			},
			error: (message: string) => {
				if (message.includes("404")) {
					logger.warn(message);
				} else {
					logger.error(message);
				}
			},
		},
	});
}

export async function createCommitStatus(
	octokit: Octokit,
	owner: string,
	repo: string,
	sha: string,
	state: "pending" | "success" | "failure" | "error",
	description: string,
	targetUrl?: string,
): Promise<void> {
	try {
		await octokit.rest.repos.createCommitStatus({
			owner,
			repo,
			sha,
			state,
			context: "Ploy",
			description,
			...(targetUrl && { target_url: targetUrl }),
		});

		logger.info("Created commit status", {
			owner,
			repo,
			sha,
			state,
			description,
			targetUrl,
		});
	} catch (error) {
		logger.error(
			"Failed to create commit status",
			error instanceof Error ? error : new Error(String(error)),
		);
		throw error;
	}
}

// A project's status for a commit is determined by its most recent deployment,
// so re-runs replace earlier attempts instead of inflating the counts.
// DISTINCT ON keeps the filtering in the database and returns at most one row
// per project regardless of how many times a commit was re-deployed. Scoped to
// a repository because the same commit SHA and branch can exist in forks.
async function findLatestDeploymentsPerProject(
	repositoryId: string,
	commitSha: string,
	branch: string,
) {
	const rows = await db
		.selectDistinctOn([tables.deployment.projectId], {
			deployment: tables.deployment,
			project: tables.project,
		})
		.from(tables.deployment)
		.innerJoin(
			tables.project,
			eq(tables.deployment.projectId, tables.project.id),
		)
		.where(
			and(
				eq(tables.project.repositoryId, repositoryId),
				eq(tables.deployment.commitSha, commitSha),
				eq(tables.deployment.branch, branch),
			),
		)
		.orderBy(
			tables.deployment.projectId,
			desc(tables.deployment.createdAt),
			desc(tables.deployment.id),
		);

	return rows.map((row) => ({ ...row.deployment, project: row.project }));
}

export async function updateAggregatedCommitStatus(
	octokit: Octokit,
	owner: string,
	repo: string,
	repositoryId: string,
	commitSha: string,
	branch: string,
): Promise<void> {
	try {
		// Latest deployment per project for this commit (with project info for URL construction)
		const deployments = await findLatestDeploymentsPerProject(
			repositoryId,
			commitSha,
			branch,
		);

		if (deployments.length === 0) {
			logger.debug("No deployments found for aggregated commit status", {
				commitSha,
				branch,
			});
			return;
		}

		// Determine aggregate status based on all deployments
		const allSuccess = deployments.every(
			(d) => d.status === DeploymentStatus.SUCCESS,
		);
		const anyFailure = deployments.some(
			(d) =>
				d.status === DeploymentStatus.FAILURE ||
				d.status === DeploymentStatus.TIMEOUT,
		);
		const allCompleted = deployments.every(
			(d) =>
				d.status === DeploymentStatus.SUCCESS ||
				d.status === DeploymentStatus.FAILURE ||
				d.status === DeploymentStatus.TIMEOUT,
		);

		let state: "pending" | "success" | "failure";
		let description: string;

		if (allSuccess) {
			state = "success";
			description =
				deployments.length === 1
					? "Project deployed successfully"
					: `All ${String(deployments.length)} projects deployed successfully`;
		} else if (anyFailure && allCompleted) {
			state = "failure";
			const failedCount = deployments.filter(
				(d) =>
					d.status === DeploymentStatus.FAILURE ||
					d.status === DeploymentStatus.TIMEOUT,
			).length;
			description =
				deployments.length === 1
					? "Deployment failed"
					: `${String(failedCount)} of ${String(deployments.length)} projects failed`;
		} else {
			// Still pending - some deployments are in progress
			state = "pending";
			const completedCount = deployments.filter(
				(d) =>
					d.status === DeploymentStatus.SUCCESS ||
					d.status === DeploymentStatus.FAILURE ||
					d.status === DeploymentStatus.TIMEOUT,
			).length;
			description =
				deployments.length === 1
					? "Building..."
					: `Deploying ${String(deployments.length)} project(s)... (${String(completedCount)}/${String(deployments.length)} complete)`;
		}

		// Construct the target URL for the commit check
		const uiUrl = getUiUrl(logger);
		let targetUrl: string | undefined;

		// Filter deployments that have valid projects
		const deploymentsWithProjects = deployments.filter((d) => d.project);

		if (deploymentsWithProjects.length === 1) {
			// Single deployment: link directly to the deployment detail page
			const deployment = deploymentsWithProjects[0];
			const project = deployment.project;
			if (project) {
				targetUrl = `${uiUrl}/dashboard/${project.organizationId}/${project.id}/deployments/${deployment.id}`;
			}
		} else if (deploymentsWithProjects.length > 1) {
			// Multiple deployments: link to org deployments page with commit filter
			const firstProject = deploymentsWithProjects[0].project;
			if (firstProject) {
				targetUrl = `${uiUrl}/dashboard/${firstProject.organizationId}/deployments?commitSha=${commitSha}&branch=${encodeURIComponent(branch)}`;
			}
		}

		await createCommitStatus(
			octokit,
			owner,
			repo,
			commitSha,
			state,
			description,
			targetUrl,
		);

		logger.info("Updated aggregated commit status", {
			owner,
			repo,
			commitSha,
			state,
			description,
			deploymentCount: deployments.length,
			targetUrl,
		});
	} catch (error) {
		logger.error(
			"Failed to update aggregated commit status",
			error instanceof Error ? error : new Error(String(error)),
		);
	}
}

export async function updateConsolidatedPrCommentForCommit(
	appOctokit: Octokit,
	repositoryId: string,
	commitSha: string,
	branch: string,
): Promise<void> {
	try {
		// Get repository info
		const [repository] = await db
			.select()
			.from(tables.repository)
			.where(eq(tables.repository.id, repositoryId))
			.limit(1);

		if (!repository) {
			logger.warn("Repository not found for PR comment update", {
				repositoryId,
			});
			return;
		}

		const [owner, repo] = repository.fullName.split("/");

		// Latest deployment per project for this commit
		const deployments = await findLatestDeploymentsPerProject(
			repositoryId,
			commitSha,
			branch,
		);

		if (deployments.length === 0) {
			logger.debug("No deployments found for PR comment update", {
				repositoryId,
				commitSha,
				branch,
			});
			return;
		}

		// Check if any deployment has a PR number
		const prNumber = deployments.find((d) => d.prNumber)?.prNumber;
		if (!prNumber) {
			logger.debug("No PR number found for deployments", {
				repositoryId,
				commitSha,
				branch,
			});
			return;
		}

		// Build project deployment info array
		const customDomainSuffix = process.env.CUSTOM_DOMAIN ?? "ploy.localtest.me";
		const shortCommitSha = commitSha.substring(0, 7);
		const uiUrl = getUiUrl(logger);

		const projectDeployments: ProjectDeploymentInfo[] = deployments
			.filter((d) => d.project && d.project.deploymentUrl) // Only include projects with deployment URLs
			.map((d) => {
				// TypeScript now knows project is not null due to filter above
				const project = d.project; // eslint-disable-line @typescript-eslint/no-non-null-assertion
				const branchPreviewUrl = `${project.deploymentUrl}---${d.sanitizedBranch}.${customDomainSuffix}`;
				const shaPreviewUrl = `${project.deploymentUrl}--${shortCommitSha}.${customDomainSuffix}`;
				const deploymentPageUrl = `${uiUrl}/dashboard/${project.organizationId}/${project.id}/deployments/${d.id}`;

				let state: "pending" | "success" | "failure";
				if (d.status === DeploymentStatus.SUCCESS) {
					state = "success";
				} else if (
					d.status === DeploymentStatus.FAILURE ||
					d.status === DeploymentStatus.TIMEOUT
				) {
					state = "failure";
				} else {
					state = "pending";
				}

				return {
					projectName: project.name,
					state,
					branchPreviewUrl,
					shaPreviewUrl,
					deploymentPageUrl,
					deploymentId: d.id,
					isPrivate: project.deploymentProtection !== "none",
				};
			});

		if (projectDeployments.length === 0) {
			logger.warn("No valid project deployments found for PR comment", {
				repositoryId,
				commitSha,
				branch,
			});
			return;
		}

		// Update the consolidated PR comment
		const updated = await createOrUpdateConsolidatedPrComment(
			appOctokit,
			owner,
			repo,
			prNumber,
			repositoryId,
			branch,
			commitSha,
			projectDeployments,
		);
		if (!updated) {
			return;
		}

		logger.info("Updated consolidated PR comment", {
			repositoryId,
			commitSha,
			branch,
			prNumber,
			projectCount: projectDeployments.length,
		});
	} catch (error) {
		logger.error(
			"Failed to update consolidated PR comment",
			error instanceof Error ? error : new Error(String(error)),
		);
		// Don't throw - PR comment update failures shouldn't fail the deployment
	}
}

export async function createGitHubDeployment(
	octokit: Octokit,
	owner: string,
	repo: string,
	sha: string,
	branch: string,
	isProduction: boolean,
	deploymentUrl: string,
): Promise<number | null> {
	try {
		const baseEnvironment = isProduction ? "production" : "preview";
		const environment = `${deploymentUrl}--${baseEnvironment}`;

		const { data: deployment } = await octokit.rest.repos.createDeployment({
			owner,
			repo,
			ref: sha,
			environment,
			auto_merge: false,
			required_contexts: [],
			description: `Deploy ${branch} to ${baseEnvironment}`,
		});

		if ("id" in deployment) {
			logger.info("Created GitHub deployment", {
				owner,
				repo,
				sha,
				branch,
				environment,
				deploymentId: deployment.id,
			});

			return deployment.id;
		}

		logger.warn("GitHub deployment creation returned unexpected response", {
			owner,
			repo,
			sha,
			branch,
			environment,
			response: deployment,
		});
		return null;
	} catch (error) {
		logger.error(
			"Failed to create GitHub deployment",
			error instanceof Error ? error : new Error(String(error)),
		);
		return null;
	}
}

export async function updateGitHubDeploymentStatus(
	octokit: Octokit,
	owner: string,
	repo: string,
	deploymentId: number,
	state: "pending" | "success" | "failure" | "error",
	environmentUrl?: string,
	description?: string,
): Promise<void> {
	try {
		await octokit.rest.repos.createDeploymentStatus({
			owner,
			repo,
			deployment_id: deploymentId,
			state,
			...(environmentUrl && { environment_url: environmentUrl }),
			...(description && { description }),
		});

		logger.info("Updated GitHub deployment status", {
			owner,
			repo,
			deploymentId,
			state,
			environmentUrl,
			description,
		});
	} catch (error) {
		logger.error(
			"Failed to update GitHub deployment status",
			error instanceof Error ? error : new Error(String(error)),
		);
	}
}

export async function getDeploymentEnvironmentUrl(
	projectId: string,
	commitSha: string,
	branch: string,
	defaultBranch: string,
	baseDeploymentUrl: string,
): Promise<string> {
	const customDomainSuffix = process.env.CUSTOM_DOMAIN ?? "ploy.localtest.me";
	const isProduction = branch === defaultBranch;

	if (isProduction) {
		const customDomain = await db.query.customDomain.findFirst({
			where: {
				projectId: { eq: projectId },
				branch: { eq: branch },
				verified: { eq: true },
			},
		});

		if (customDomain) {
			return `https://${customDomain.domain}`;
		}

		return `https://${baseDeploymentUrl}.${customDomainSuffix}`;
	}

	const shortCommitSha = commitSha.substring(0, 7);
	return `https://${baseDeploymentUrl}--${shortCommitSha}.${customDomainSuffix}`;
}

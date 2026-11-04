import {
	db,
	eq,
	getGitHubAppInstallationToken,
	getGitHubToken,
	RepositoryProvider,
	tables,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";
import {
	type DeploymentStatusContext,
	type DeploymentStatusReporter,
	noopReporter,
	SourceAuthError,
} from "@meetploy/source";

import {
	createGitHubDeployment,
	createOctokit,
	getDeploymentEnvironmentUrl,
	updateAggregatedCommitStatus,
	updateConsolidatedPrCommentForCommit,
	updateGitHubDeploymentStatus,
} from "./github-status.js";

import type { Octokit } from "@octokit/rest";

type Repository = typeof tables.repository.$inferSelect;

interface GitHubClients {
	octokit: Octokit;
	owner: string;
	repo: string;
}

/** Build log line when no GitHub credential can report the deployment. */
export const GITHUB_ACCESS_ERROR_MESSAGE =
	"Ploy's GitHub App can't access this repository and no GitHub account token is available. Make sure the Ploy GitHub App is installed with access to this repository.";

/**
 * What reporting a deployment to GitHub needs: GitHub deployments and their
 * statuses, the commit status, and the PR comment (an issue comment).
 */
export const STATUS_TOKEN_PERMISSIONS = {
	contents: "read",
	deployments: "write",
	statuses: "write",
	// GitHub authorizes comments on PRs through pull_requests, not issues.
	pull_requests: "write",
	issues: "write",
} as const;

/**
 * Token for reporting a deployment to GitHub. The Ploy GitHub App can do all of
 * it, so prefer a short-lived installation token narrowed to this repository and
 * those permissions. The owner's OAuth token is only a fallback (e.g. a
 * self-hosted Ploy without a GitHub App): it reaches every repository the user
 * can access and expires after 8 hours, and refreshing it needs the OAuth client
 * secret, which the build control plane should not have to hold.
 */
export async function resolveStatusToken(
	repository: Pick<Repository, "id" | "userId">,
): Promise<string | null> {
	if (!process.env.GITHUB_APP_ID && !process.env.GITHUB_APP_PRIVATE_KEY) {
		return await getGitHubToken(repository.userId);
	}
	return await getGitHubAppInstallationToken(repository.id, {
		permissions: STATUS_TOKEN_PERMISSIONS,
	}).catch(() => {
		logger.warn("Could not mint a GitHub App token for deployment status", {
			repositoryId: repository.id,
		});
		return null;
	});
}

function truncateForGitHub(message: string): string {
	return message.length > 100 ? `${message.substring(0, 97)}...` : message;
}

/**
 * Mirrors deployment progress to GitHub: a GitHub deployment per build, the
 * aggregated commit status, and the consolidated PR comment.
 */
export class GitHubStatusReporter implements DeploymentStatusReporter {
	public constructor(private readonly repository: Repository) {}

	private async getClients(required: boolean): Promise<GitHubClients | null> {
		// A deployment can last an hour, as long as an installation token's TTL.
		// Resolve again for each lifecycle event instead of retaining expired auth.
		const token = await resolveStatusToken(this.repository);
		if (!token) {
			if (required) {
				throw new SourceAuthError();
			}
			logger.warn("No GitHub token to report deployment status", {
				repositoryId: this.repository.id,
			});
			return null;
		}
		const octokit = createOctokit(token);
		const [owner, repo] = this.repository.fullName.split("/");
		return { octokit, owner, repo };
	}

	private async environmentUrl(context: DeploymentStatusContext) {
		if (context.environmentUrl) {
			return context.environmentUrl;
		}
		const [project] = await db
			.select()
			.from(tables.project)
			.where(eq(tables.project.id, context.projectId))
			.limit(1);
		if (!project) {
			return undefined;
		}
		return await getDeploymentEnvironmentUrl(
			project.id,
			context.commitSha,
			context.branch,
			this.repository.defaultBranch,
			project.deploymentUrl,
		);
	}

	private async githubDeploymentId(deploymentId: string) {
		const [deployment] = await db
			.select({ githubDeploymentId: tables.deployment.githubDeploymentId })
			.from(tables.deployment)
			.where(eq(tables.deployment.id, deploymentId))
			.limit(1);
		return deployment?.githubDeploymentId ?? null;
	}

	public async onStart(context: DeploymentStatusContext): Promise<void> {
		const clients = await this.getClients(true);
		if (!clients) {
			return;
		}
		const { octokit, owner, repo } = clients;
		const [project] = await db
			.select()
			.from(tables.project)
			.where(eq(tables.project.id, context.projectId))
			.limit(1);
		const deploymentUrl = project?.deploymentUrl ?? context.projectId;

		const githubDeploymentId = await createGitHubDeployment(
			octokit,
			owner,
			repo,
			context.commitSha,
			context.branch,
			context.branch === this.repository.defaultBranch,
			deploymentUrl,
		);
		if (githubDeploymentId) {
			await db
				.update(tables.deployment)
				.set({ githubDeploymentId })
				.where(eq(tables.deployment.id, context.deploymentId));
		}

		await updateAggregatedCommitStatus(
			octokit,
			owner,
			repo,
			this.repository.id,
			context.commitSha,
			context.branch,
		);

		if (githubDeploymentId) {
			await updateGitHubDeploymentStatus(
				octokit,
				owner,
				repo,
				githubDeploymentId,
				"pending",
				await this.environmentUrl(context),
				"Building...",
			);
		}
	}

	public async onSuccess(context: DeploymentStatusContext): Promise<void> {
		const clients = await this.getClients(false);
		if (!clients) {
			return;
		}
		const { octokit, owner, repo } = clients;
		await updateAggregatedCommitStatus(
			octokit,
			owner,
			repo,
			this.repository.id,
			context.commitSha,
			context.branch,
		);
		const githubDeploymentId = await this.githubDeploymentId(
			context.deploymentId,
		);
		if (githubDeploymentId) {
			await updateGitHubDeploymentStatus(
				octokit,
				owner,
				repo,
				githubDeploymentId,
				"success",
				await this.environmentUrl(context),
				"Project deployed successfully",
			);
		}
		await updateConsolidatedPrCommentForCommit(
			octokit,
			this.repository.id,
			context.commitSha,
			context.branch,
		);
	}

	public async onFailure(
		context: DeploymentStatusContext,
		errorMessage: string,
	): Promise<void> {
		const clients = await this.getClients(false);
		if (!clients) {
			return;
		}
		const { octokit, owner, repo } = clients;
		await updateAggregatedCommitStatus(
			octokit,
			owner,
			repo,
			this.repository.id,
			context.commitSha,
			context.branch,
		);
		const githubDeploymentId = await this.githubDeploymentId(
			context.deploymentId,
		);
		if (githubDeploymentId) {
			await updateGitHubDeploymentStatus(
				octokit,
				owner,
				repo,
				githubDeploymentId,
				"failure",
				await this.environmentUrl(context),
				errorMessage,
			);
		}
		await updateConsolidatedPrCommentForCommit(
			octokit,
			this.repository.id,
			context.commitSha,
			context.branch,
		);
	}

	public async onTimeout(context: DeploymentStatusContext): Promise<void> {
		await this.onFailure(context, "Deployment timed out");
	}
}

export function createStatusReporter(
	repository: Repository,
): DeploymentStatusReporter {
	return repository.provider === RepositoryProvider.PLOY
		? noopReporter
		: new GitHubStatusReporter(repository);
}

export function formatFailureDescription(errorMessage: string): string {
	return `Deployment failed: ${truncateForGitHub(errorMessage)}`;
}

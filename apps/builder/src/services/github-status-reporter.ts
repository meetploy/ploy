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
	appOctokit: Octokit;
	owner: string;
	repo: string;
}

function truncateForGitHub(message: string): string {
	return message.length > 100 ? `${message.substring(0, 97)}...` : message;
}

/**
 * Mirrors deployment progress to GitHub: a GitHub deployment per build, the
 * aggregated commit status, and the consolidated PR comment.
 */
export class GitHubStatusReporter implements DeploymentStatusReporter {
	private clients: GitHubClients | null = null;

	public constructor(private readonly repository: Repository) {}

	private async getClients(required: boolean): Promise<GitHubClients | null> {
		if (this.clients) {
			return this.clients;
		}
		const token = await getGitHubToken(this.repository.userId);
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
		const appToken = await getGitHubAppInstallationToken(this.repository.id);
		const [owner, repo] = this.repository.fullName.split("/");
		this.clients = {
			octokit,
			appOctokit: appToken ? createOctokit(appToken) : octokit,
			owner,
			repo,
		};
		return this.clients;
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
		const { octokit, appOctokit, owner, repo } = clients;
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
			appOctokit,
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
		const { octokit, appOctokit, owner, repo } = clients;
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
			appOctokit,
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

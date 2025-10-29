import { db, DeploymentStatus, eq, sql, tables } from "@ploy/db";
import { logger } from "@ploy/logger";

import type { Octokit } from "@octokit/rest";

function generateLockId(
	repositoryId: string,
	prNumber: number,
	branch: string,
): number {
	const str = `${repositoryId}-${prNumber}-${branch}`;
	let hash = 0;
	for (let i = 0; i < str.length; i++) {
		const char = str.charCodeAt(i);
		hash = (hash << 5) - hash + char;
		hash = hash & hash;
	}
	return Math.abs(hash);
}

export type PrCommentState = "pending" | "success" | "failure";

interface DeploymentInfo {
	projectName: string;
	status: DeploymentStatus;
	branchPreviewUrl: string;
	shaPreviewUrl: string;
	deploymentPageUrl?: string;
}

function getStatusEmoji(status: DeploymentStatus): string {
	switch (status) {
		case DeploymentStatus.SUCCESS:
			return "✅";
		case DeploymentStatus.FAILURE:
			return "❌";
		case DeploymentStatus.PENDING:
		case DeploymentStatus.SYNCING:
		case DeploymentStatus.BUILDING:
		case DeploymentStatus.UPLOADING:
			return "🚀";
		default:
			return "⏳";
	}
}

function getStatusText(status: DeploymentStatus): string {
	switch (status) {
		case DeploymentStatus.SUCCESS:
			return "Success";
		case DeploymentStatus.FAILURE:
			return "Failed";
		case DeploymentStatus.PENDING:
			return "Pending";
		case DeploymentStatus.SYNCING:
			return "Syncing";
		case DeploymentStatus.BUILDING:
			return "Building";
		case DeploymentStatus.UPLOADING:
			return "Uploading";
		default:
			return status;
	}
}

export function formatPrCommentBody(deployments: DeploymentInfo[]): string {
	if (deployments.length === 0) {
		return `## 🚀 Ploy Deployments

No deployments found for this PR.

---
*Deployed with [Ploy](https://meetploy.com)*`;
	}

	const allSuccessful = deployments.every(
		(d) => d.status === DeploymentStatus.SUCCESS,
	);
	const anyFailed = deployments.some(
		(d) => d.status === DeploymentStatus.FAILURE,
	);
	const anyPending = deployments.some((d) =>
		[
			DeploymentStatus.PENDING,
			DeploymentStatus.SYNCING,
			DeploymentStatus.BUILDING,
			DeploymentStatus.UPLOADING,
		].includes(d.status),
	);

	let headerEmoji = "🚀";
	let headerText = "Deploying previews...";

	if (allSuccessful) {
		headerEmoji = "✅";
		headerText = "All deployments successful!";
	} else if (anyFailed) {
		headerEmoji = "⚠️";
		headerText = "Some deployments have issues";
	} else if (anyPending) {
		headerEmoji = "🚀";
		headerText = "Deploying previews...";
	}

	const tableRows = deployments
		.map((deployment) => {
			const emoji = getStatusEmoji(deployment.status);
			const statusText = getStatusText(deployment.status);
			const branchLink = `[Preview](https://${deployment.branchPreviewUrl})`;
			const shaLink = `[Preview](https://${deployment.shaPreviewUrl})`;
			const deploymentLink = deployment.deploymentPageUrl
				? `[Details](${deployment.deploymentPageUrl})`
				: "-";

			return `| ${emoji} ${deployment.projectName} | ${statusText} | ${branchLink} | ${shaLink} | ${deploymentLink} |`;
		})
		.join("\n");

	return `## ${headerEmoji} ${headerText}

| Project | Status | Branch Preview | Commit Preview | Details |
|---------|--------|----------------|----------------|---------|
${tableRows}

---
*Deployed with [Ploy](https://meetploy.com)*`;
}

async function getAllDeploymentsForPr(
	repositoryId: string,
	prNumber: number,
	branch: string,
	commitSha: string,
): Promise<DeploymentInfo[]> {
	const deployments = await db.query.deployment.findMany({
		where: {
			commitSha: { eq: commitSha },
			branch: { eq: branch },
			prNumber: { eq: prNumber },
		},
		with: {
			project: {
				columns: {
					name: true,
					deploymentUrl: true,
				},
				with: {
					repository: {
						columns: {
							id: true,
						},
					},
				},
			},
		},
	});

	const relevantDeployments = deployments.filter(
		(d) => d.project?.repository?.id === repositoryId,
	);

	return relevantDeployments
		.filter((d) => d.project !== null)
		.map((deployment) => {
			const baseUrl = deployment.project!.deploymentUrl;
			const branchPreviewUrl = `${deployment.sanitizedBranch}.${baseUrl}`;
			const shaPreviewUrl = `${deployment.commitSha.substring(0, 7)}.${baseUrl}`;
			const deploymentPageUrl = deployment.url;

			return {
				projectName: deployment.project!.name,
				status: deployment.status,
				branchPreviewUrl,
				shaPreviewUrl,
				deploymentPageUrl,
			};
		});
}

export async function updatePrComment(
	octokit: Octokit,
	owner: string,
	repo: string,
	repositoryId: string,
	prNumber: number,
	branch: string,
	commitSha: string,
): Promise<void> {
	try {
		const prComment = await db.query.githubPrComment.findFirst({
			where: {
				repositoryId: { eq: repositoryId },
				prNumber: { eq: prNumber },
				branch: { eq: branch },
			},
		});

		if (!prComment) {
			logger.debug("No PR comment found", { repositoryId, prNumber, branch });
			return;
		}

		const deployments = await getAllDeploymentsForPr(
			repositoryId,
			prNumber,
			branch,
			commitSha,
		);

		const body = formatPrCommentBody(deployments);

		await octokit.rest.issues.updateComment({
			owner,
			repo,
			comment_id: prComment.commentId,
			body,
		});

		await db
			.update(tables.githubPrComment)
			.set({
				commitSha,
				updatedAt: new Date(),
			})
			.where(eq(tables.githubPrComment.id, prComment.id));

		logger.info("Updated PR comment", {
			owner,
			repo,
			repositoryId,
			prNumber,
			branch,
			commentId: prComment.commentId,
			deploymentsCount: deployments.length,
		});
	} catch (error) {
		logger.error(
			"Failed to update PR comment",
			error instanceof Error ? error : new Error(String(error)),
		);
	}
}

export async function createOrUpdatePrComment(
	octokit: Octokit,
	owner: string,
	repo: string,
	prNumber: number,
	repositoryId: string,
	branch: string,
	commitSha: string,
): Promise<void> {
	const lockId = generateLockId(repositoryId, prNumber, branch);

	try {
		await db.execute(sql`SELECT pg_advisory_lock(${lockId})`);

		try {
			const deployments = await getAllDeploymentsForPr(
				repositoryId,
				prNumber,
				branch,
				commitSha,
			);

			const body = formatPrCommentBody(deployments);

			const existingComment = await db.query.githubPrComment.findFirst({
				where: {
					repositoryId: { eq: repositoryId },
					prNumber: { eq: prNumber },
					branch: { eq: branch },
				},
			});

			if (existingComment) {
				await octokit.rest.issues.updateComment({
					owner,
					repo,
					comment_id: existingComment.commentId,
					body,
				});

				await db
					.update(tables.githubPrComment)
					.set({
						commitSha,
						updatedAt: new Date(),
					})
					.where(eq(tables.githubPrComment.id, existingComment.id));

				logger.info("Updated PR comment", {
					owner,
					repo,
					prNumber,
					commentId: existingComment.commentId,
					deploymentsCount: deployments.length,
				});
			} else {
				const { data: comment } = await octokit.rest.issues.createComment({
					owner,
					repo,
					issue_number: prNumber,
					body,
				});

				await db.insert(tables.githubPrComment).values({
					repositoryId,
					prNumber,
					commentId: comment.id,
					branch,
					commitSha,
				});

				logger.info("Created PR comment", {
					owner,
					repo,
					prNumber,
					commentId: comment.id,
					deploymentsCount: deployments.length,
				});
			}
		} finally {
			await db.execute(sql`SELECT pg_advisory_unlock(${lockId})`);
		}
	} catch (error) {
		logger.error(
			"Failed to create/update PR comment",
			error instanceof Error ? error : new Error(String(error)),
		);
	}
}

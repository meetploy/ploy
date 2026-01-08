import { db, eq, sql, tables } from "@meetploy/db";
import { logger } from "@meetploy/logger";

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

export interface ProjectDeploymentInfo {
	projectName: string;
	state: PrCommentState;
	branchPreviewUrl: string;
	shaPreviewUrl: string;
	deploymentPageUrl?: string;
	deploymentId: string;
}

export function formatPrCommentBody(
	state: PrCommentState,
	branchPreviewUrl: string,
	shaPreviewUrl: string,
	deploymentPageUrl?: string,
): string {
	let emoji: string;
	let statusText: string;

	switch (state) {
		case "pending":
			emoji = "🚀";
			statusText = "Deploying preview...";
			break;
		case "success":
			emoji = "✅";
			statusText = "Deployment successful!";
			break;
		case "failure":
			emoji = "❌";
			statusText = "Deployment failed";
			break;
	}

	const deploymentPageLink = deploymentPageUrl
		? `- **Deployment Page:** [View on Ploy](${deploymentPageUrl})\n`
		: "";

	return `## ${emoji} ${statusText}

### Preview URLs
- **Branch Preview:** [${branchPreviewUrl}](https://${branchPreviewUrl})
- **Commit Preview:** [${shaPreviewUrl}](https://${shaPreviewUrl})
${deploymentPageLink}
---
*Deployed with [Ploy](https://meetploy.com)*`;
}

export function formatConsolidatedPrCommentBody(
	projects: ProjectDeploymentInfo[],
): string {
	if (projects.length === 0) {
		return "";
	}

	// Determine overall status
	const allSuccess = projects.every((p) => p.state === "success");
	const anyFailure = projects.some((p) => p.state === "failure");
	const allPending = projects.every((p) => p.state === "pending");

	let overallEmoji: string;
	let overallStatus: string;

	if (allSuccess) {
		overallEmoji = "✅";
		overallStatus = "All deployments successful!";
	} else if (anyFailure) {
		overallEmoji = "❌";
		overallStatus = "Some deployments failed";
	} else if (allPending) {
		overallEmoji = "🚀";
		overallStatus = "Deploying previews...";
	} else {
		overallEmoji = "⏳";
		overallStatus = "Deployments in progress...";
	}

	let body = `## ${overallEmoji} ${overallStatus}\n\n`;

	if (projects.length === 1) {
		const project = projects[0];
		body += `### Preview URLs\n`;
		body += `- **Branch Preview:** [${project.branchPreviewUrl}](https://${project.branchPreviewUrl})\n`;
		body += `- **Commit Preview:** [${project.shaPreviewUrl}](https://${project.shaPreviewUrl})\n`;
		if (project.deploymentPageUrl) {
			body += `- **Deployment Page:** [View on Ploy](${project.deploymentPageUrl})\n`;
		}
	} else {
		body += `| Project | Deployment | Branch Preview | Commit Preview |\n`;
		body += `| :--- | :----- | :------ | :------ |\n`;

		for (const project of projects) {
			let statusBadge: string;
			let statusText: string;

			switch (project.state) {
				case "pending":
					statusBadge = "🚀";
					statusText = "Deploying";
					break;
				case "success":
					statusBadge = "✅";
					statusText = "Ready";
					break;
				case "failure":
					statusBadge = "❌";
					statusText = "Failed";
					break;
			}

			const projectLink = project.deploymentPageUrl
				? `[${project.projectName}](${project.deploymentPageUrl})`
				: project.projectName;

			const deploymentLink = project.deploymentPageUrl
				? `${statusBadge} [${statusText}](${project.deploymentPageUrl})`
				: `${statusBadge} ${statusText}`;

			const branchPreviewLink = `[Preview](https://${project.branchPreviewUrl})`;
			const commitPreviewLink = `[Preview](https://${project.shaPreviewUrl})`;

			body += `| ${projectLink} | ${deploymentLink} | ${branchPreviewLink} | ${commitPreviewLink} |\n`;
		}
		body += `\n`;
	}

	body += `---\n*Deployed with [Ploy](https://meetploy.com)*`;

	return body;
}

export async function updatePrComment(
	octokit: Octokit,
	owner: string,
	repo: string,
	deploymentId: string,
	state: PrCommentState,
	branchPreviewUrl: string,
	shaPreviewUrl: string,
	deploymentPageUrl?: string,
): Promise<void> {
	try {
		const [prComment] = await db.query.githubPrComment.findMany({
			where: {
				deploymentId: { eq: deploymentId },
			},
			limit: 1,
		});

		if (!prComment) {
			logger.debug("No PR comment found for deployment", { deploymentId });
			return;
		}

		const body = formatPrCommentBody(
			state,
			branchPreviewUrl,
			shaPreviewUrl,
			deploymentPageUrl,
		);

		await octokit.rest.issues.updateComment({
			owner,
			repo,
			comment_id: prComment.commentId,
			body,
		});

		logger.info("Updated PR comment", {
			owner,
			repo,
			deploymentId,
			commentId: prComment.commentId,
			state,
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
	deploymentId: string,
	branch: string,
	commitSha: string,
	state: PrCommentState,
	branchPreviewUrl: string,
	shaPreviewUrl: string,
	deploymentPageUrl?: string,
): Promise<void> {
	const lockId = generateLockId(repositoryId, prNumber, branch);

	try {
		await db.execute(sql`SELECT pg_advisory_lock(${lockId})`);

		try {
			const body = formatPrCommentBody(
				state,
				branchPreviewUrl,
				shaPreviewUrl,
				deploymentPageUrl,
			);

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
						deploymentId,
						commitSha,
						updatedAt: new Date(),
					})
					.where(eq(tables.githubPrComment.id, existingComment.id));

				logger.info("Updated PR comment", {
					owner,
					repo,
					prNumber,
					commentId: existingComment.commentId,
					state,
				});
			} else {
				const { data: comment } = await octokit.rest.issues.createComment({
					owner,
					repo,
					issue_number: prNumber,
					body,
				});

				await db.insert(tables.githubPrComment).values({
					deploymentId,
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
					state,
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

export async function createOrUpdateConsolidatedPrComment(
	octokit: Octokit,
	owner: string,
	repo: string,
	prNumber: number,
	repositoryId: string,
	branch: string,
	commitSha: string,
	projects: ProjectDeploymentInfo[],
): Promise<void> {
	const lockId = generateLockId(repositoryId, prNumber, branch);

	try {
		await db.execute(sql`SELECT pg_advisory_lock(${lockId})`);

		try {
			const body = formatConsolidatedPrCommentBody(projects);

			if (!body) {
				logger.warn("No body generated for PR comment", {
					repositoryId,
					prNumber,
					branch,
					projectCount: projects.length,
				});
				return;
			}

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

				// Update with the first deployment ID (maintaining DB constraint)
				await db
					.update(tables.githubPrComment)
					.set({
						deploymentId: projects[0].deploymentId,
						commitSha,
						updatedAt: new Date(),
					})
					.where(eq(tables.githubPrComment.id, existingComment.id));

				logger.info("Updated consolidated PR comment", {
					owner,
					repo,
					prNumber,
					commentId: existingComment.commentId,
					projectCount: projects.length,
				});
			} else {
				const { data: comment } = await octokit.rest.issues.createComment({
					owner,
					repo,
					issue_number: prNumber,
					body,
				});

				// Store with the first deployment ID (maintaining DB constraint)
				await db.insert(tables.githubPrComment).values({
					deploymentId: projects[0].deploymentId,
					repositoryId,
					prNumber,
					commentId: comment.id,
					branch,
					commitSha,
				});

				logger.info("Created consolidated PR comment", {
					owner,
					repo,
					prNumber,
					commentId: comment.id,
					projectCount: projects.length,
				});
			}
		} finally {
			await db.execute(sql`SELECT pg_advisory_unlock(${lockId})`);
		}
	} catch (error) {
		logger.error(
			"Failed to create/update consolidated PR comment",
			error instanceof Error ? error : new Error(String(error)),
		);
	}
}

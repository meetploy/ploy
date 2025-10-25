import { db, eq, tables } from "@ploy/db";
import { logger } from "@ploy/logger";

import type { Octokit } from "@octokit/rest";

export type PrCommentState = "pending" | "success" | "failure";

export function formatPrCommentBody(
	state: PrCommentState,
	branchPreviewUrl: string,
	shaPreviewUrl: string,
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

	return `## ${emoji} ${statusText}

### Preview URLs
- **Branch Preview:** [${branchPreviewUrl}](https://${branchPreviewUrl})
- **Commit Preview:** [${shaPreviewUrl}](https://${shaPreviewUrl})

---
*Deployed with [Ploy](https://meetploy.com)*`;
}

export async function updatePrComment(
	octokit: Octokit,
	owner: string,
	repo: string,
	deploymentId: string,
	state: PrCommentState,
	branchPreviewUrl: string,
	shaPreviewUrl: string,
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

		const body = formatPrCommentBody(state, branchPreviewUrl, shaPreviewUrl);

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
): Promise<void> {
	try {
		const body = formatPrCommentBody(state, branchPreviewUrl, shaPreviewUrl);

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
	} catch (error) {
		logger.error(
			"Failed to create/update PR comment",
			error instanceof Error ? error : new Error(String(error)),
		);
	}
}

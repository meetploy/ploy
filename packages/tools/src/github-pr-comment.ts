import { db, eq, tables } from "@meetploy/db";
import { logger } from "@meetploy/logger";

import type { Octokit } from "@octokit/rest";

export type PrCommentState = "pending" | "success" | "failure";

export interface ProjectDeploymentInfo {
	projectName: string;
	state: PrCommentState;
	branchPreviewUrl: string;
	shaPreviewUrl: string;
	deploymentPageUrl?: string;
	deploymentId: string;
	/** Whether the preview URLs ask for a Ploy sign-in. */
	isPrivate: boolean;
}

function formatPrivatePreviewsNote(projects: ProjectDeploymentInfo[]): string {
	const privateProjects = projects.filter((project) => project.isPrivate);
	if (privateProjects.length === 0) {
		return "";
	}
	const subject =
		privateProjects.length === projects.length
			? "These previews are private"
			: `Previews of ${privateProjects.map((project) => project.projectName).join(", ")} are private`;
	return `🔒 ${subject}: they open after signing in to Ploy as a member of the project's organization. [Learn more](https://docs.meetploy.com/platform/deployment-protection)\n\n`;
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

	const note = formatPrivatePreviewsNote(projects);
	if (note && projects.length === 1) {
		body += `\n`;
	}
	body += note;

	body += `---\n*Deployed with [Ploy](https://meetploy.com)*`;

	return body;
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
): Promise<boolean> {
	try {
		const body = formatConsolidatedPrCommentBody(projects);

		if (!body) {
			logger.warn("No body generated for PR comment", {
				repositoryId,
				prNumber,
				branch,
				projectCount: projects.length,
			});
			return false;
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
			return true;
		}

		const { data: comment } = await octokit.rest.issues.createComment({
			owner,
			repo,
			issue_number: prNumber,
			body,
		});

		// Concurrent deployments on the same PR branch race here. The unique
		// constraint on (repository_id, pr_number, branch) decides the winner;
		// whoever loses falls back to updating the surviving comment rather than
		// leaving a second one behind. This replaces a session-level advisory lock
		// that was taken on a pooled connection — its unlock frequently ran on a
		// different connection and silently failed, and it was held across the
		// GitHub API calls above.
		const [inserted] = await db
			.insert(tables.githubPrComment)
			.values({
				deploymentId: projects[0].deploymentId,
				repositoryId,
				prNumber,
				commentId: comment.id,
				branch,
				commitSha,
			})
			.onConflictDoNothing({
				target: [
					tables.githubPrComment.repositoryId,
					tables.githubPrComment.prNumber,
					tables.githubPrComment.branch,
				],
			})
			.returning({ id: tables.githubPrComment.id });

		if (!inserted) {
			// Another deployment won the race and its comment is the canonical one;
			// fold this content into it and drop the comment just created.
			await octokit.rest.issues.deleteComment({
				owner,
				repo,
				comment_id: comment.id,
			});

			const winner = await db.query.githubPrComment.findFirst({
				where: {
					repositoryId: { eq: repositoryId },
					prNumber: { eq: prNumber },
					branch: { eq: branch },
				},
			});

			if (winner) {
				await octokit.rest.issues.updateComment({
					owner,
					repo,
					comment_id: winner.commentId,
					body,
				});
				return true;
			}

			return false;
		}

		logger.info("Created consolidated PR comment", {
			owner,
			repo,
			prNumber,
			commentId: comment.id,
			projectCount: projects.length,
		});
		return true;
	} catch (error) {
		logger.error(
			"Failed to create/update consolidated PR comment",
			error instanceof Error ? error : new Error(String(error)),
		);
		return false;
	}
}

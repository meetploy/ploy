import {
	uniqueNamesGenerator,
	adjectives,
	animals,
	NumberDictionary,
} from "unique-names-generator";

import { db, DeploymentStatus, tables } from "@ploy/db";
import { logger } from "@ploy/logger";
import { sanitizeBranchForUrl } from "@ploy/shared";

export function generateDeploymentUrl(): string {
	const numberDictionary = NumberDictionary.generate({ min: 100, max: 999 });
	const name = uniqueNamesGenerator({
		dictionaries: [adjectives, animals, numberDictionary],
		separator: "-",
		length: 3,
	});
	return name;
}

function slugify(text: string): string {
	return text
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
}

export async function generateProjectDeploymentUrl(
	repositoryName: string,
): Promise<string> {
	const slug = slugify(repositoryName);

	// Try up to 100 times to find a unique deployment URL
	for (let attempt = 0; attempt < 100; attempt++) {
		const randomNumber = Math.floor(Math.random() * 900) + 100;
		const deploymentName = `${slug}-${randomNumber}`;

		// Check if this deployment URL is already taken by another project
		const existingProject = await db.query.project.findFirst({
			where: {
				deploymentUrl: {
					eq: deploymentName,
				},
			},
		});

		if (!existingProject) {
			return deploymentName;
		}
	}

	// Fallback to fully random name if we couldn't find a unique one
	logger.warn("Could not generate unique project deployment URL with slug", {
		repositoryName,
		slug,
	});
	return generateDeploymentUrl();
}

export async function createPendingDeployment(
	projectId: string,
	commitSha: string,
	branch: string,
	baseDeploymentUrl: string,
	commitMessage?: string | null,
	prNumber?: number | null,
): Promise<string> {
	try {
		// Generate deployment-specific URL with short commit SHA
		const shortCommitSha = commitSha.substring(0, 7);
		const deploymentUrl = `${baseDeploymentUrl}--${shortCommitSha}`;

		const sanitizedBranch = sanitizeBranchForUrl(branch);

		const [deployment] = await db
			.insert(tables.deployment)
			.values({
				projectId,
				commitSha,
				commitMessage: commitMessage || null,
				branch,
				sanitizedBranch,
				prNumber: prNumber || null,
				status: DeploymentStatus.PENDING,
				url: deploymentUrl,
				startedAt: new Date(),
			})
			.returning();

		logger.info("Created pending deployment", {
			deploymentId: deployment.id,
			projectId,
			commitSha,
			commitMessage: commitMessage || null,
			branch,
			url: deploymentUrl,
		});

		return deployment.id;
	} catch (error) {
		logger.error(
			"Failed to create pending deployment",
			error instanceof Error ? error : new Error(String(error)),
		);
		throw error;
	}
}

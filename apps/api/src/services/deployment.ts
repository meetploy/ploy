import {
	uniqueNamesGenerator,
	adjectives,
	animals,
	NumberDictionary,
} from "unique-names-generator";

import { assertProjectOrganizationActive } from "@/lib/billing.js";

import { db, DeploymentStatus, ProjectStatus, tables } from "@meetploy/db";
import { logger } from "@meetploy/logger";
import { getMaxBranchLength, sanitizeBranchForUrl } from "@meetploy/shared";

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
		const deploymentName = `${slug}-${String(randomNumber)}`;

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

export async function generateUniqueProjectName(
	baseName: string,
	organizationId: string,
): Promise<string> {
	// Check if the base name already has a suffix like "-1", "-2", etc.
	const suffixMatch = baseName.match(/^(.+)-(\d+)$/);
	let nameWithoutSuffix = baseName;
	let startingSuffix = 0;

	if (suffixMatch) {
		nameWithoutSuffix = suffixMatch[1];
		startingSuffix = parseInt(suffixMatch[2], 10);
	}

	// First, check if the base name is available
	const existingWithBaseName = await db.query.project.findFirst({
		where: {
			organizationId: {
				eq: organizationId,
			},
			name: {
				eq: baseName,
			},
			status: {
				ne: ProjectStatus.DELETED,
			},
		},
	});

	if (!existingWithBaseName) {
		return baseName;
	}

	// If base name exists, find the next available suffix
	// Start from the detected suffix (or 1 if none) and increment
	let suffix = startingSuffix > 0 ? startingSuffix + 1 : 1;
	const maxAttempts = 1000;

	for (let attempt = 0; attempt < maxAttempts; attempt++) {
		const candidateName = `${nameWithoutSuffix}-${String(suffix)}`;

		const existing = await db.query.project.findFirst({
			where: {
				organizationId: {
					eq: organizationId,
				},
				name: {
					eq: candidateName,
				},
				status: {
					ne: ProjectStatus.DELETED,
				},
			},
		});

		if (!existing) {
			return candidateName;
		}

		suffix++;
	}

	// Fallback: append timestamp if we somehow can't find a unique name
	logger.warn("Could not generate unique project name with suffix", {
		baseName,
		organizationId,
	});
	return `${nameWithoutSuffix}-${String(Date.now())}`;
}

export async function createPendingDeployment(
	projectId: string,
	commitSha: string,
	branch: string,
	baseDeploymentUrl: string,
	commitMessage?: string | null,
	prNumber?: number | null,
	clearCache = false,
): Promise<string> {
	try {
		await assertProjectOrganizationActive(projectId);

		// Check if a deployment already exists for this project + commit + branch
		const existingDeployment = await db.query.deployment.findFirst({
			where: {
				projectId: { eq: projectId },
				commitSha: { eq: commitSha },
				branch: { eq: branch },
			},
		});

		if (existingDeployment) {
			logger.info("Deployment already exists, returning existing ID", {
				deploymentId: existingDeployment.id,
				projectId,
				commitSha,
				branch,
			});
			return existingDeployment.id;
		}

		// Generate deployment-specific URL with short commit SHA
		const shortCommitSha = commitSha.substring(0, 7);
		const deploymentUrl = `${baseDeploymentUrl}--${shortCommitSha}`;

		const maxBranchLength = getMaxBranchLength(baseDeploymentUrl);
		const sanitizedBranch = sanitizeBranchForUrl(branch, maxBranchLength);

		const [deployment] = await db
			.insert(tables.deployment)
			.values({
				projectId,
				commitSha,
				commitMessage: commitMessage ?? null,
				branch,
				sanitizedBranch,
				prNumber: prNumber ?? null,
				status: DeploymentStatus.PENDING,
				url: deploymentUrl,
				startedAt: new Date(),
				clearCache,
			})
			.returning();

		logger.info("Created pending deployment", {
			deploymentId: deployment.id,
			projectId,
			commitSha,
			commitMessage: commitMessage ?? null,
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

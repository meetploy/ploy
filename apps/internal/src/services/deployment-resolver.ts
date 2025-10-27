import { HTTPException } from "hono/http-exception";

import { getSWRCache } from "@ploy/cache";
import { db, DeploymentStatus, eq, tables } from "@ploy/db";
import { logger } from "@ploy/logger";

async function getEnvironmentVariables(
	projectId: string,
): Promise<Record<string, string>> {
	const variables = await db.query.environmentVariable.findMany({
		where: {
			projectId,
		},
	});

	return variables.reduce(
		(acc, variable) => {
			acc[variable.key] = variable.value;
			return acc;
		},
		{} as Record<string, string>,
	);
}

async function resolveDeploymentUncached(url: string): Promise<{
	projectId: string;
	deploymentId: string;
	projectKind: "static" | "dynamic";
	customDomainId?: string;
	environmentVariables?: Record<string, string>;
}> {
	// Extract hostname from URL if it's a full URL
	let hostname: string;
	try {
		const parsedUrl = new URL(url);
		hostname = parsedUrl.hostname;
	} catch {
		// If it's not a valid URL, assume it's already a hostname
		hostname = url;
	}

	// Check if this is a custom domain first (before stripping the platform domain)
	const customDomainRecord = await db.query.customDomain.findFirst({
		where: { domain: hostname.toLowerCase() },
	});

	if (customDomainRecord) {
		// This is a custom domain request
		// Verify the custom domain if not already verified
		if (!customDomainRecord.verified) {
			try {
				await db
					.update(tables.customDomain)
					.set({
						verified: true,
						verifiedAt: new Date(),
					})
					.where(eq(tables.customDomain.id, customDomainRecord.id));

				logger.info("Custom domain verified", {
					customDomainId: customDomainRecord.id,
					domain: customDomainRecord.domain,
				});
			} catch (error) {
				logger.error(
					"Failed to verify custom domain",
					error instanceof Error ? error : new Error(String(error)),
				);
			}
		}

		// Get the project for this custom domain
		const project = await db.query.project.findFirst({
			where: { id: customDomainRecord.projectId },
		});

		if (!project) {
			logger.error("Project not found for custom domain", {
				domain: hostname,
			});
			throw new HTTPException(404, {
				message: "Project not found",
			});
		}

		if (!project.latestDeploymentId) {
			throw new HTTPException(404, {
				message: "No deployment found for this custom domain",
			});
		}

		const environmentVariables = await getEnvironmentVariables(project.id);

		return {
			projectId: project.id,
			deploymentId: project.latestDeploymentId,
			projectKind: project.kind,
			customDomainId: customDomainRecord.id,
			environmentVariables,
		};
	}

	// Strip custom domain suffix if present
	const customDomain = process.env.CUSTOM_DOMAIN || "ploy.localtest.me";
	if (customDomain && hostname.endsWith(`.${customDomain}`)) {
		hostname = hostname.slice(0, -customDomain.length - 1);
	}

	// Check for branch format first (---) then SHA format (--)
	if (hostname.includes("---")) {
		// Branch-based lookup: baseurl---branch
		const parts = hostname.split("---");
		const baseUrl = parts[0]!;
		const branchName = parts[1]!;

		const project = await db.query.project.findFirst({
			where: { deploymentUrl: baseUrl },
		});

		if (!project) {
			logger.error("Project not found for baseUrl", { baseUrl });
			throw new HTTPException(404, {
				message: "Project not found",
			});
		}

		// Get the latest successful deployment on this branch
		const deployment = await db.query.deployment.findFirst({
			where: {
				projectId: project.id,
				branch: branchName,
				status: DeploymentStatus.SUCCESS,
			},
			orderBy: (deployment, { desc }) => [desc(deployment.createdAt)],
		});

		if (!deployment) {
			throw new HTTPException(404, {
				message: "Deployment not found",
			});
		}

		const environmentVariables = await getEnvironmentVariables(project.id);

		return {
			projectId: project.id,
			deploymentId: deployment.id,
			projectKind: project.kind,
			environmentVariables,
		};
	} else if (hostname.includes("--")) {
		// SHA-based lookup: baseurl--sha (exact URL match, SUCCESS status only)
		const deployment = await db.query.deployment.findFirst({
			where: { url: hostname, status: DeploymentStatus.SUCCESS },
		});

		if (!deployment) {
			throw new HTTPException(404, {
				message: "Deployment not found or not ready yet",
			});
		}

		const project = await db.query.project.findFirst({
			where: { id: deployment.projectId },
		});

		if (!project) {
			throw new HTTPException(404, {
				message: "Project not found",
			});
		}

		const environmentVariables = await getEnvironmentVariables(
			deployment.projectId,
		);

		return {
			projectId: deployment.projectId,
			deploymentId: deployment.id,
			projectKind: project.kind,
			environmentVariables,
		};
	} else {
		// exact format; production deployment - use latestDeploymentId
		const project = await db.query.project.findFirst({
			where: { deploymentUrl: hostname },
		});

		if (!project) {
			logger.warn("Project not found for hostname", { hostname });
			throw new HTTPException(404, {
				message: "Project not found",
			});
		}

		if (!project.latestDeploymentId) {
			throw new HTTPException(404, {
				message: "No deployment found for this project",
			});
		}

		const environmentVariables = await getEnvironmentVariables(project.id);

		return {
			projectId: project.id,
			deploymentId: project.latestDeploymentId,
			projectKind: project.kind,
			environmentVariables,
		};
	}
}

export async function resolveDeployment(url: string): Promise<{
	projectId: string;
	deploymentId: string;
	projectKind: "static" | "dynamic";
	customDomainId?: string;
	environmentVariables?: Record<string, string>;
}> {
	return await getSWRCache(
		`deployment-resolver:${url.toLowerCase()}`,
		() => resolveDeploymentUncached(url),
		{
			freshSeconds: 15,
			staleSeconds: 30,
		},
	);
}

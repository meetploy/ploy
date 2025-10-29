import { HTTPException } from "hono/http-exception";

import { getSWRCache } from "@ploy/cache";
import { db, DeploymentStatus, eq, tables } from "@ploy/db";
import { logger } from "@ploy/logger";
import { sanitizeBranchForUrl } from "@ploy/shared";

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
	// Check if this is a custom domain first (before stripping the platform domain)
	const customDomainRecord = await db.query.customDomain.findFirst({
		where: { domain: url.toLowerCase() },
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
				domain: url,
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
	if (customDomain && url.endsWith(`.${customDomain}`)) {
		// eslint-disable-next-line no-param-reassign
		url = url.slice(0, -customDomain.length - 1);
	}

	// Check for branch format first (---) then SHA format (--)
	if (url.includes("---")) {
		// Branch-based lookup: baseurl---branch
		const parts = url.split("---");
		const baseUrl = parts[0]!;
		const sanitizedBranchFromUrl = parts[1]!;

		const project = await db.query.project.findFirst({
			where: { deploymentUrl: baseUrl },
		});

		if (!project) {
			logger.error("Project not found for baseUrl", { baseUrl });
			throw new HTTPException(404, {
				message: "Project not found",
			});
		}

		// Get all successful deployments for this project and find the one with matching sanitized branch
		const deployments = await db.query.deployment.findMany({
			where: {
				projectId: project.id,
				status: DeploymentStatus.SUCCESS,
			},
			orderBy: (deployment, { desc }) => [desc(deployment.createdAt)],
		});

		const deployment = deployments.find(
			(d) => sanitizeBranchForUrl(d.branch) === sanitizedBranchFromUrl,
		);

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
	} else if (url.includes("--")) {
		// SHA-based lookup: baseurl--sha (exact URL match, SUCCESS status only)
		const deployment = await db.query.deployment.findFirst({
			where: { url: url, status: DeploymentStatus.SUCCESS },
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
			where: { deploymentUrl: url },
		});

		if (!project) {
			logger.warn("Project not found for hostname", { hostname: url });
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
	try {
		const _ = new URL("https://" + url);
	} catch {
		throw new HTTPException(400, {
			message: "Invalid URL for resolve deployment, expects hostname",
		});
	}
	return await getSWRCache(
		`deployment-resolver:${url.toLowerCase()}`,
		() => resolveDeploymentUncached(url),
		{
			freshSeconds: 10,
			staleSeconds: 20,
		},
	);
}

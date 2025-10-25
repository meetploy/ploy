import { HTTPException } from "hono/http-exception";

import { db, DeploymentStatus } from "@ploy/db";
import { logger } from "@ploy/logger";

export async function resolveDeployment(url: string): Promise<{
	projectId: string;
	deploymentId: string;
	customDomainId?: string;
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
	// First try exact match
	let customDomainRecord = await db.query.customDomain.findFirst({
		where: { domain: hostname.toLowerCase() },
	});

	// If no exact match, check if hostname is a subdomain of any custom domain
	if (!customDomainRecord) {
		// Get all custom domains and check if hostname ends with any of them
		const allCustomDomains = await db.query.customDomain.findMany();
		for (const domain of allCustomDomains) {
			// Check if hostname is exactly the domain or is a subdomain of it
			if (
				hostname.toLowerCase() === domain.domain.toLowerCase() ||
				hostname.toLowerCase().endsWith(`.${domain.domain.toLowerCase()}`)
			) {
				customDomainRecord = domain;
				break;
			}
		}
	}

	if (customDomainRecord) {
		// This is a custom domain request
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

		// Get the latest successful deployment on the branch specified for this custom domain
		const deployment = await db.query.deployment.findFirst({
			where: {
				projectId: project.id,
				branch: customDomainRecord.branch,
				status: DeploymentStatus.SUCCESS,
			},
			orderBy: (deployment, { desc }) => [desc(deployment.createdAt)],
		});

		if (!deployment) {
			throw new HTTPException(404, {
				message: "No successful deployment found for this custom domain",
			});
		}

		return {
			projectId: project.id,
			deploymentId: deployment.id,
			customDomainId: customDomainRecord.id,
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
				message: "No successful deployment found for this branch",
			});
		}

		return {
			projectId: project.id,
			deploymentId: deployment.id,
		};
	} else if (hostname.includes("--")) {
		// SHA-based lookup: baseurl--sha (exact URL match)
		const deployment = await db.query.deployment.findFirst({
			where: { url: hostname },
		});

		if (!deployment) {
			throw new HTTPException(404, {
				message: "Deployment not found",
			});
		}

		return {
			projectId: deployment.projectId,
			deploymentId: deployment.id,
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

		return {
			projectId: project.id,
			deploymentId: project.latestDeploymentId,
		};
	}
}

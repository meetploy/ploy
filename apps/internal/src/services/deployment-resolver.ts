import { HTTPException } from "hono/http-exception";

import { db } from "@ploy/db";
import { logger } from "@ploy/logger";

export async function resolveDeployment(
	url: string,
): Promise<{ projectId: string; deploymentId: string }> {
	// Extract hostname from URL if it's a full URL
	let hostname: string;
	try {
		const parsedUrl = new URL(url);
		hostname = parsedUrl.hostname;
		logger.info("Parsed URL to hostname", { url, hostname });
	} catch {
		// If it's not a valid URL, assume it's already a hostname
		hostname = url;
		logger.info("Using URL as hostname directly", { url, hostname });
	}

	// Strip custom domain suffix if present
	const customDomain = process.env.CUSTOM_DOMAIN;
	if (customDomain && hostname.endsWith(`.${customDomain}`)) {
		hostname = hostname.slice(0, -customDomain.length - 1);
		logger.info("Stripped custom domain from hostname", {
			customDomain,
			strippedHostname: hostname,
		});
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
			throw new HTTPException(404, {
				message: "Project not found",
			});
		}

		// Get the latest successful deployment on this branch
		const deployment = await db.query.deployment.findFirst({
			where: {
				projectId: project.id,
				branch: branchName,
				status: "success",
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
		// exact format; production deployment - get latest successful deployment
		logger.info("Looking for production deployment", { hostname });

		const project = await db.query.project.findFirst({
			where: { deploymentUrl: hostname },
		});

		if (!project) {
			logger.error("Project not found for hostname", { hostname });
			throw new HTTPException(404, {
				message: "Project not found",
			});
		}

		logger.info("Project found", {
			projectId: project.id,
			deploymentUrl: project.deploymentUrl,
		});

		// Get the latest successful deployment for this project
		const deployment = await db.query.deployment.findFirst({
			where: {
				projectId: project.id,
				status: "success",
			},
			orderBy: (deployment, { desc }) => [desc(deployment.createdAt)],
		});

		if (!deployment) {
			throw new HTTPException(404, {
				message: "No successful deployment found for this project",
			});
		}

		return {
			projectId: project.id,
			deploymentId: deployment.id,
		};
	}
}

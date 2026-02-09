/**
 * Default platform domain resolver.
 *
 * Handles URLs in these formats:
 * - baseurl.CUSTOM_DOMAIN (production)
 * - baseurl---sanitizedBranch.CUSTOM_DOMAIN (branch preview)
 * - baseurl--sha.CUSTOM_DOMAIN (commit preview)
 *
 * This is the base resolver that works for self-hosted deployments.
 */

import { db, DeploymentStatus } from "@meetploy/db";
import { logger } from "@meetploy/logger";

import type { ResolvedDeployment } from "../types.js";
import {
	buildResolvedDeployment,
	getLatestBranchDeployment,
	getVerifiedCustomDomainForBranch,
} from "./helpers.js";
import type { DeploymentResolverPlugin } from "./types.js";

export class PlatformDomainResolver implements DeploymentResolverPlugin {
	name = "platform-domain";
	priority = 0; // Lowest priority - runs last

	async resolve(hostname: string): Promise<ResolvedDeployment | null> {
		const customDomain = process.env.CUSTOM_DOMAIN || "ploy.localtest.me";
		let url = hostname.toLowerCase();

		// Only handle URLs that end with our platform domain
		if (!url.endsWith(`.${customDomain}`)) {
			return null;
		}

		// Strip custom domain suffix
		url = url.slice(0, -customDomain.length - 1);

		// Check for branch format first (---) then SHA format (--)
		if (url.includes("---")) {
			return this.resolveBranchDeployment(url, hostname);
		} else if (url.includes("--")) {
			return this.resolveShaDeployment(url, hostname);
		} else {
			return this.resolveProductionDeployment(url, hostname);
		}
	}

	private async resolveBranchDeployment(
		url: string,
		hostname: string,
	): Promise<ResolvedDeployment | null> {
		// Branch-based lookup: baseurl---sanitizedBranch
		const parts = url.split("---");
		const baseUrl = parts[0]!;
		const sanitizedBranchFromUrl = parts[1]!;

		const project = await db.query.project.findFirst({
			where: { deploymentUrl: baseUrl },
		});

		if (!project) {
			logger.warn("Project not found for baseUrl", { baseUrl });
			return null;
		}

		const deploymentId = await getLatestBranchDeployment(
			project.id,
			sanitizedBranchFromUrl,
		);

		if (!deploymentId) {
			logger.warn("No deployment found for branch", {
				baseUrl,
				branch: sanitizedBranchFromUrl,
			});
			return null;
		}

		const deployment = await db.query.deployment.findFirst({
			where: { id: deploymentId },
		});

		if (!deployment) {
			return null;
		}

		// Check for custom domain for this branch
		const customDomainRecord = await getVerifiedCustomDomainForBranch(
			project.id,
			deployment.branch,
		);

		return buildResolvedDeployment(
			project,
			deploymentId,
			customDomainRecord ?? hostname,
		);
	}

	private async resolveShaDeployment(
		url: string,
		hostname: string,
	): Promise<ResolvedDeployment | null> {
		// SHA-based lookup: baseurl--sha (exact URL match, SUCCESS status only)
		const deployment = await db.query.deployment.findFirst({
			where: { url: url, status: DeploymentStatus.SUCCESS },
		});

		if (!deployment) {
			logger.debug("No deployment found for SHA URL", { url });
			return null;
		}

		const project = await db.query.project.findFirst({
			where: { id: deployment.projectId },
		});

		if (!project) {
			return null;
		}

		// Check for custom domain for this branch
		const customDomainRecord = await getVerifiedCustomDomainForBranch(
			project.id,
			deployment.branch,
		);

		return buildResolvedDeployment(
			project,
			deployment.id,
			customDomainRecord ?? hostname,
		);
	}

	private async resolveProductionDeployment(
		url: string,
		hostname: string,
	): Promise<ResolvedDeployment | null> {
		// Production deployment - use latestDeploymentId
		const project = await db.query.project.findFirst({
			where: { deploymentUrl: url },
		});

		if (!project) {
			logger.debug("Project not found for hostname", { hostname: url });
			return null;
		}

		if (!project.latestDeploymentId) {
			logger.debug("No latest deployment for project", { projectId: project.id });
			return null;
		}

		const deployment = await db.query.deployment.findFirst({
			where: { id: project.latestDeploymentId },
		});

		if (!deployment) {
			return null;
		}

		// Check for custom domain for this branch
		const customDomainRecord = await getVerifiedCustomDomainForBranch(
			project.id,
			deployment.branch,
		);

		return buildResolvedDeployment(
			project,
			project.latestDeploymentId,
			customDomainRecord ?? hostname,
		);
	}
}

// Export singleton instance for convenience
export const platformDomainResolver = new PlatformDomainResolver();

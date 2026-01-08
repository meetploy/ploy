import { HTTPException } from "hono/http-exception";

import { getSWRCache } from "@ploy/cache";
import { db, DeploymentStatus, eq, tables } from "@ploy/db";
import { logger } from "@ploy/logger";
import { constructPloyUrls } from "@ploy/shared";

interface DatabaseBinding {
	bindingName: string;
	databaseId: string;
}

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

async function getDatabaseBindings(
	projectId: string,
): Promise<DatabaseBinding[]> {
	const bindings = await db.query.projectDatabaseBinding.findMany({
		where: {
			projectId,
		},
	});

	return bindings.map((b) => ({
		bindingName: b.bindingName,
		databaseId: b.databaseId,
	}));
}

async function enrichWithPloyUrls(
	environmentVariables: Record<string, string>,
	projectId: string,
	deploymentId: string,
	customDomain?: string,
): Promise<Record<string, string>> {
	const project = await db.query.project.findFirst({
		where: { id: projectId },
	});

	const deployment = await db.query.deployment.findFirst({
		where: { id: deploymentId },
	});

	if (!project || !deployment) {
		return environmentVariables;
	}

	const customDomainSuffix = process.env.CUSTOM_DOMAIN || "ploy.localtest.me";
	const { shaUrl, branchUrl, previewUrl } = constructPloyUrls(
		project.deploymentUrl,
		deployment.commitSha,
		deployment.branch,
		customDomainSuffix,
		customDomain,
	);

	return {
		...environmentVariables,
		PLOY_URL_SHA_URL: shaUrl,
		PLOY_BRANCH_URL: branchUrl,
		PLOY_PREVIEW_URL: previewUrl,
	};
}

async function resolveDeploymentUncached(url: string): Promise<{
	projectId: string;
	deploymentId: string;
	projectKind: "static" | "dynamic";
	organizationId: string;
	customDomainId?: string;
	environmentVariables?: Record<string, string>;
	usesD1?: boolean;
	usesQueue?: boolean;
	databaseBindings?: DatabaseBinding[];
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
			logger.warn("Project not found for custom domain", {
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
		const enrichedEnvVars = await enrichWithPloyUrls(
			environmentVariables,
			project.id,
			project.latestDeploymentId,
			customDomainRecord.domain,
		);
		const databaseBindings = await getDatabaseBindings(project.id);

		return {
			projectId: project.id,
			deploymentId: project.latestDeploymentId,
			projectKind: project.kind,
			organizationId: project.organizationId,
			customDomainId: customDomainRecord.id,
			environmentVariables: enrichedEnvVars,
			usesD1: project.usesD1,
			usesQueue: project.usesQueue,
			databaseBindings:
				databaseBindings.length > 0 ? databaseBindings : undefined,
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
		// Branch-based lookup: baseurl---sanitizedBranch
		const parts = url.split("---");
		const baseUrl = parts[0]!;
		const sanitizedBranchFromUrl = parts[1]!;

		const project = await db.query.project.findFirst({
			where: { deploymentUrl: baseUrl },
		});

		if (!project) {
			logger.warn("Project not found for baseUrl", { baseUrl });
			throw new HTTPException(404, {
				message: "Project not found",
			});
		}

		// Get the latest successful deployment on this sanitized branch
		const deployment = await db.query.deployment.findFirst({
			where: {
				projectId: project.id,
				sanitizedBranch: sanitizedBranchFromUrl,
				status: DeploymentStatus.SUCCESS,
			},
			orderBy: (deployment, { desc }) => [desc(deployment.createdAt)],
		});

		if (!deployment) {
			throw new HTTPException(404, {
				message: "Deployment not found",
			});
		}

		const customDomainRecord = await db.query.customDomain.findFirst({
			where: {
				projectId: project.id,
				branch: deployment.branch,
				verified: true,
			},
		});

		const environmentVariables = await getEnvironmentVariables(project.id);
		const enrichedEnvVars = await enrichWithPloyUrls(
			environmentVariables,
			project.id,
			deployment.id,
			customDomainRecord?.domain,
		);
		const databaseBindings = await getDatabaseBindings(project.id);

		return {
			projectId: project.id,
			deploymentId: deployment.id,
			projectKind: project.kind,
			organizationId: project.organizationId,
			environmentVariables: enrichedEnvVars,
			usesD1: project.usesD1,
			usesQueue: project.usesQueue,
			databaseBindings:
				databaseBindings.length > 0 ? databaseBindings : undefined,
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

		const customDomainRecord = await db.query.customDomain.findFirst({
			where: {
				projectId: project.id,
				branch: deployment.branch,
				verified: true,
			},
		});

		const environmentVariables = await getEnvironmentVariables(
			deployment.projectId,
		);
		const enrichedEnvVars = await enrichWithPloyUrls(
			environmentVariables,
			deployment.projectId,
			deployment.id,
			customDomainRecord?.domain,
		);
		const databaseBindings = await getDatabaseBindings(project.id);

		return {
			projectId: deployment.projectId,
			deploymentId: deployment.id,
			projectKind: project.kind,
			organizationId: project.organizationId,
			environmentVariables: enrichedEnvVars,
			usesD1: project.usesD1,
			usesQueue: project.usesQueue,
			databaseBindings:
				databaseBindings.length > 0 ? databaseBindings : undefined,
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

		const deployment = await db.query.deployment.findFirst({
			where: { id: project.latestDeploymentId },
		});

		if (!deployment) {
			throw new HTTPException(404, {
				message: "Deployment not found",
			});
		}

		const customDomainRecord = await db.query.customDomain.findFirst({
			where: {
				projectId: project.id,
				branch: deployment.branch,
				verified: true,
			},
		});

		const environmentVariables = await getEnvironmentVariables(project.id);
		const enrichedEnvVars = await enrichWithPloyUrls(
			environmentVariables,
			project.id,
			project.latestDeploymentId,
			customDomainRecord?.domain,
		);
		const databaseBindings = await getDatabaseBindings(project.id);

		return {
			projectId: project.id,
			deploymentId: project.latestDeploymentId,
			projectKind: project.kind,
			organizationId: project.organizationId,
			environmentVariables: enrichedEnvVars,
			usesD1: project.usesD1,
			usesQueue: project.usesQueue,
			databaseBindings:
				databaseBindings.length > 0 ? databaseBindings : undefined,
		};
	}
}

export async function resolveDeployment(url: string): Promise<{
	projectId: string;
	deploymentId: string;
	projectKind: "static" | "dynamic";
	organizationId: string;
	customDomainId?: string;
	environmentVariables?: Record<string, string>;
	usesD1?: boolean;
	usesQueue?: boolean;
	databaseBindings?: DatabaseBinding[];
}> {
	try {
		const _ = new URL("https://" + url);
	} catch {
		throw new HTTPException(400, {
			message: "Invalid URL for resolve deployment, expects hostname",
		});
	}

	// Disable caching in E2E tests to ensure fresh data
	if (process.env.E2E_TEST === "true") {
		return await resolveDeploymentUncached(url);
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

import { HTTPException } from "hono/http-exception";

import { getSWRCache } from "@meetploy/cache";
import {
	db,
	DeploymentStatus,
	DnsManagementMode,
	eq,
	tables,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";
import { constructPloyUrls, substituteEnvVars } from "@meetploy/shared";

interface DatabaseBinding {
	bindingName: string;
	databaseId: string;
}

interface QueueBinding {
	bindingName: string;
	queueId: string;
	queueName: string;
}

interface WorkflowBinding {
	bindingName: string;
	workflowId: string;
	workflowName: string;
}

interface CacheBinding {
	bindingName: string;
	cacheId: string;
	cacheName: string;
}

interface StateBinding {
	bindingName: string;
	stateId: string;
	stateName: string;
}

interface FsBinding {
	bindingName: string;
	fsId: string;
	fsName: string;
}

interface TimerBinding {
	bindingName: string;
	timerId: string;
	timerName: string;
}

interface AuthBinding {
	bindingName: string;
	databaseId: string;
	jwtSecret: string;
}

async function getEnvironmentVariables(
	projectId: string,
): Promise<Record<string, string>> {
	const variables = await db.query.environmentVariable.findMany({
		where: {
			projectId: { eq: projectId },
		},
	});

	return variables.reduce<Record<string, string>>((acc, variable) => {
		acc[variable.key] = variable.value;
		return acc;
	}, {});
}

async function getDatabaseBindings(
	projectId: string,
): Promise<DatabaseBinding[]> {
	const bindings = await db
		.select({
			bindingName: tables.projectDatabaseBinding.bindingName,
			databaseId: tables.projectDatabaseBinding.databaseId,
		})
		.from(tables.projectDatabaseBinding)
		.where(eq(tables.projectDatabaseBinding.projectId, projectId));

	return bindings;
}

async function getQueueBindings(projectId: string): Promise<QueueBinding[]> {
	const bindings = await db
		.select({
			bindingName: tables.projectQueueBinding.bindingName,
			queueId: tables.projectQueueBinding.queueId,
			queueName: tables.queue.name,
		})
		.from(tables.projectQueueBinding)
		.leftJoin(
			tables.queue,
			eq(tables.projectQueueBinding.queueId, tables.queue.id),
		)
		.where(eq(tables.projectQueueBinding.projectId, projectId));

	return bindings.map((b) => ({
		bindingName: b.bindingName,
		queueId: b.queueId,
		queueName: b.queueName ?? "",
	}));
}

async function getWorkflowBindings(
	projectId: string,
): Promise<WorkflowBinding[]> {
	const bindings = await db
		.select({
			bindingName: tables.projectWorkflowBinding.bindingName,
			workflowId: tables.projectWorkflowBinding.workflowId,
			workflowName: tables.workflow.name,
		})
		.from(tables.projectWorkflowBinding)
		.leftJoin(
			tables.workflow,
			eq(tables.projectWorkflowBinding.workflowId, tables.workflow.id),
		)
		.where(eq(tables.projectWorkflowBinding.projectId, projectId));

	return bindings.map((b) => ({
		bindingName: b.bindingName,
		workflowId: b.workflowId,
		workflowName: b.workflowName ?? "",
	}));
}

async function getCacheBindings(projectId: string): Promise<CacheBinding[]> {
	const bindings = await db
		.select({
			bindingName: tables.projectCacheBinding.bindingName,
			cacheId: tables.projectCacheBinding.cacheId,
			cacheName: tables.cache.name,
		})
		.from(tables.projectCacheBinding)
		.leftJoin(
			tables.cache,
			eq(tables.projectCacheBinding.cacheId, tables.cache.id),
		)
		.where(eq(tables.projectCacheBinding.projectId, projectId));

	return bindings.map((b) => ({
		bindingName: b.bindingName,
		cacheId: b.cacheId,
		cacheName: b.cacheName ?? "",
	}));
}

async function getStateBindings(projectId: string): Promise<StateBinding[]> {
	const bindings = await db
		.select({
			bindingName: tables.projectStateBinding.bindingName,
			stateId: tables.projectStateBinding.stateId,
			stateName: tables.state.name,
		})
		.from(tables.projectStateBinding)
		.leftJoin(
			tables.state,
			eq(tables.projectStateBinding.stateId, tables.state.id),
		)
		.where(eq(tables.projectStateBinding.projectId, projectId));

	return bindings.map((b) => ({
		bindingName: b.bindingName,
		stateId: b.stateId,
		stateName: b.stateName ?? "",
	}));
}

async function getFsBindings(projectId: string): Promise<FsBinding[]> {
	const bindings = await db
		.select({
			bindingName: tables.projectFileStorageBinding.bindingName,
			fileStorageId: tables.projectFileStorageBinding.fileStorageId,
			fsName: tables.fileStorage.name,
		})
		.from(tables.projectFileStorageBinding)
		.leftJoin(
			tables.fileStorage,
			eq(tables.projectFileStorageBinding.fileStorageId, tables.fileStorage.id),
		)
		.where(eq(tables.projectFileStorageBinding.projectId, projectId));

	return bindings.map((b) => ({
		bindingName: b.bindingName,
		fsId: b.fileStorageId,
		fsName: b.fsName ?? "",
	}));
}

async function getTimerBindings(projectId: string): Promise<TimerBinding[]> {
	const bindings = await db
		.select({
			bindingName: tables.projectTimerBinding.bindingName,
			timerId: tables.projectTimerBinding.timerId,
			timerName: tables.timer.name,
		})
		.from(tables.projectTimerBinding)
		.leftJoin(
			tables.timer,
			eq(tables.projectTimerBinding.timerId, tables.timer.id),
		)
		.where(eq(tables.projectTimerBinding.projectId, projectId));

	return bindings.map((b) => ({
		bindingName: b.bindingName,
		timerId: b.timerId,
		timerName: b.timerName ?? "",
	}));
}

async function getAuthBinding(projectId: string): Promise<AuthBinding | null> {
	const bindings = await db
		.select({
			bindingName: tables.projectAuthBinding.bindingName,
			databaseId: tables.projectAuthBinding.databaseId,
			jwtSecret: tables.projectAuthBinding.jwtSecret,
		})
		.from(tables.projectAuthBinding)
		.where(eq(tables.projectAuthBinding.projectId, projectId))
		.limit(1);

	if (bindings.length === 0) {
		return null;
	}

	return bindings[0];
}

async function resolveViaOrganizationDomain(url: string): Promise<{
	projectId: string;
	deploymentId: string;
	projectKind: "static" | "dynamic";
	organizationId: string;
	environmentVariables?: Record<string, string>;
	databaseBindings?: DatabaseBinding[];
	queueBindings?: QueueBinding[];
	cacheBindings?: CacheBinding[];
	stateBindings?: StateBinding[];
	fsBindings?: FsBinding[];
	workflowBindings?: WorkflowBinding[];
	timerBindings?: TimerBinding[];
	authBinding?: AuthBinding;
	ai?: boolean;
} | null> {
	// Parse the hostname to find the org domain and subdomain
	const parts = url.toLowerCase().split(".");

	// Try to find a matching organization domain (longest match first)
	for (let i = 0; i < parts.length - 1; i++) {
		const testApex = parts.slice(i).join(".");
		const subdomain = i === 0 ? "@" : parts.slice(0, i).join(".");

		const orgDomain = await db.query.organizationDomain.findFirst({
			where: {
				domain: { eq: testApex },
				dnsManagementMode: { eq: DnsManagementMode.PLOY_MANAGED },
				nsVerified: true,
			},
		});

		if (!orgDomain) {
			continue;
		}

		// Found an org domain, now look for a ployRouting DNS record
		const dnsRecord = await db.query.dnsRecord.findFirst({
			where: {
				organizationDomainId: { eq: orgDomain.id },
				name: { eq: subdomain },
				ployRouting: true,
			},
		});

		if (!dnsRecord || !dnsRecord.projectId) {
			continue;
		}

		// Found a ploy routing record, resolve to the project
		const project = await db.query.project.findFirst({
			where: { id: { eq: dnsRecord.projectId } },
		});

		if (!project) {
			logger.warn("Project not found for org domain DNS record", {
				domain: url,
				projectId: dnsRecord.projectId,
			});
			continue;
		}

		// Determine which deployment to use
		let deploymentId: string | null = null;

		if (dnsRecord.branch) {
			// Find the latest successful deployment for this branch
			const deployment = await db.query.deployment.findFirst({
				where: {
					projectId: { eq: project.id },
					branch: { eq: dnsRecord.branch },
					status: { eq: DeploymentStatus.SUCCESS },
				},
				orderBy: (deployment, { desc }) => [desc(deployment.createdAt)],
			});

			if (deployment) {
				deploymentId = deployment.id;
			}
		}

		// Fall back to latest deployment if no branch specified or branch deployment not found
		deploymentId ??= project.latestDeploymentId;

		if (!deploymentId) {
			throw new HTTPException(404, {
				message: "No deployment found for this domain",
			});
		}

		const environmentVariables = await getEnvironmentVariables(project.id);
		const enrichedEnvVars = await enrichWithPloyUrls(
			environmentVariables,
			project.id,
			deploymentId,
			url,
		);
		const databaseBindings = await getDatabaseBindings(project.id);
		const queueBindings = await getQueueBindings(project.id);
		const workflowBindings = await getWorkflowBindings(project.id);
		const cacheBindings = await getCacheBindings(project.id);
		const stateBindings = await getStateBindings(project.id);
		const fsBindings = await getFsBindings(project.id);
		const timerBindings = await getTimerBindings(project.id);
		const authBinding = await getAuthBinding(project.id);

		logger.info("Resolved via organization domain", {
			domain: url,
			orgDomain: testApex,
			subdomain,
			projectId: project.id,
			deploymentId,
			bindingCounts: {
				db: databaseBindings.length,
				queue: queueBindings.length,
				workflow: workflowBindings.length,
				cache: cacheBindings.length,
				state: stateBindings.length,
				fs: fsBindings.length,
				timer: timerBindings.length,
				auth: authBinding !== null,
			},
		});

		return {
			projectId: project.id,
			deploymentId,
			projectKind: project.kind,
			organizationId: project.organizationId,
			environmentVariables: enrichedEnvVars,
			databaseBindings:
				databaseBindings.length > 0 ? databaseBindings : undefined,
			queueBindings: queueBindings.length > 0 ? queueBindings : undefined,
			cacheBindings: cacheBindings.length > 0 ? cacheBindings : undefined,
			stateBindings: stateBindings.length > 0 ? stateBindings : undefined,
			fsBindings: fsBindings.length > 0 ? fsBindings : undefined,
			workflowBindings:
				workflowBindings.length > 0 ? workflowBindings : undefined,
			timerBindings: timerBindings.length > 0 ? timerBindings : undefined,
			authBinding: authBinding ?? undefined,
			ai: project.ai || undefined,
		};
	}

	return null;
}

async function enrichWithPloyUrls(
	environmentVariables: Record<string, string>,
	projectId: string,
	deploymentId: string,
	customDomain?: string,
): Promise<Record<string, string>> {
	const project = await db.query.project.findFirst({
		where: { id: { eq: projectId } },
	});

	const deployment = await db.query.deployment.findFirst({
		where: { id: { eq: deploymentId } },
	});

	if (!project || !deployment) {
		return environmentVariables;
	}

	// Merge ploy.yaml env vars into the environment.
	// Resolve $VAR references against project settings env vars,
	// then merge with project settings (project settings take precedence).
	let mergedEnvVars = environmentVariables;
	const ployYamlEnv = project.ployYamlEnv;
	if (ployYamlEnv) {
		const resolvedPloyEnv: Record<string, string> = {};
		for (const [key, value] of Object.entries(ployYamlEnv)) {
			if (value.startsWith("$")) {
				const refName = value.slice(1);
				const resolved = environmentVariables[refName] ?? process.env[refName];
				if (resolved !== undefined) {
					resolvedPloyEnv[key] = resolved;
				}
			} else {
				resolvedPloyEnv[key] = value;
			}
		}
		mergedEnvVars = {
			...resolvedPloyEnv,
			...environmentVariables,
		};
	}

	const customDomainSuffix = process.env.CUSTOM_DOMAIN ?? "ploy.localtest.me";
	const ployUrls = constructPloyUrls(
		project.deploymentUrl,
		deployment.commitSha,
		deployment.branch,
		customDomainSuffix,
		customDomain,
	);

	// Substitute $PLOY_* variables in user environment variables and add PLOY URLs
	const substitutedEnvVars = substituteEnvVars(mergedEnvVars, ployUrls);
	return {
		...substitutedEnvVars,
		PLOY_URL: ployUrls.url,
		PLOY_SHA_URL: ployUrls.shaUrl,
		PLOY_BRANCH_URL: ployUrls.branchUrl,
		PLOY_LIVE_URL: ployUrls.liveUrl,
		PLOY_BRANCH: ployUrls.branch,
		PLOY_COMMIT: ployUrls.commit,
	};
}

async function resolveDeploymentUncached(url: string): Promise<{
	projectId: string;
	deploymentId: string;
	projectKind: "static" | "dynamic";
	organizationId: string;
	customDomainId?: string;
	environmentVariables?: Record<string, string>;
	databaseBindings?: DatabaseBinding[];
	queueBindings?: QueueBinding[];
	cacheBindings?: CacheBinding[];
	stateBindings?: StateBinding[];
	fsBindings?: FsBinding[];
	workflowBindings?: WorkflowBinding[];
	timerBindings?: TimerBinding[];
	authBinding?: AuthBinding;
	ai?: boolean;
}> {
	// First, try to resolve via organization domain DNS records (for Ploy-managed DNS)
	const orgDomainResult = await resolveViaOrganizationDomain(url);
	if (orgDomainResult) {
		return orgDomainResult;
	}

	// Check if this is a custom domain first (before stripping the platform domain)
	const customDomainRecord = await db.query.customDomain.findFirst({
		where: { domain: { eq: url.toLowerCase() } },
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
			where: { id: { eq: customDomainRecord.projectId } },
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
		const queueBindings = await getQueueBindings(project.id);
		const workflowBindings = await getWorkflowBindings(project.id);
		const cacheBindings = await getCacheBindings(project.id);
		const stateBindings = await getStateBindings(project.id);
		const fsBindings = await getFsBindings(project.id);
		const timerBindings = await getTimerBindings(project.id);
		const authBinding = await getAuthBinding(project.id);

		logger.info("Resolved via custom domain", {
			domain: url,
			projectId: project.id,
			deploymentId: project.latestDeploymentId,
			bindingCounts: {
				db: databaseBindings.length,
				queue: queueBindings.length,
				workflow: workflowBindings.length,
				cache: cacheBindings.length,
				state: stateBindings.length,
				fs: fsBindings.length,
				timer: timerBindings.length,
				auth: authBinding !== null,
			},
		});

		return {
			projectId: project.id,
			deploymentId: project.latestDeploymentId,
			projectKind: project.kind,
			organizationId: project.organizationId,
			customDomainId: customDomainRecord.id,
			environmentVariables: enrichedEnvVars,
			databaseBindings:
				databaseBindings.length > 0 ? databaseBindings : undefined,
			queueBindings: queueBindings.length > 0 ? queueBindings : undefined,
			cacheBindings: cacheBindings.length > 0 ? cacheBindings : undefined,
			stateBindings: stateBindings.length > 0 ? stateBindings : undefined,
			fsBindings: fsBindings.length > 0 ? fsBindings : undefined,
			workflowBindings:
				workflowBindings.length > 0 ? workflowBindings : undefined,
			timerBindings: timerBindings.length > 0 ? timerBindings : undefined,
			authBinding: authBinding ?? undefined,
			ai: project.ai || undefined,
		};
	}

	// Strip custom domain suffix if present
	const customDomain = process.env.CUSTOM_DOMAIN ?? "ploy.localtest.me";
	if (customDomain && url.endsWith(`.${customDomain}`)) {
		url = url.slice(0, -customDomain.length - 1);
	}

	// Check for branch format first (---) then SHA format (--)
	if (url.includes("---")) {
		// Branch-based lookup: baseurl---sanitizedBranch
		const parts = url.split("---");
		const baseUrl = parts[0];
		const sanitizedBranchFromUrl = parts[1];

		const project = await db.query.project.findFirst({
			where: { deploymentUrl: { eq: baseUrl } },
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
				projectId: { eq: project.id },
				sanitizedBranch: { eq: sanitizedBranchFromUrl },
				status: { eq: DeploymentStatus.SUCCESS },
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
				projectId: { eq: project.id },
				branch: { eq: deployment.branch },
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
		const queueBindings = await getQueueBindings(project.id);
		const workflowBindings = await getWorkflowBindings(project.id);
		const cacheBindings = await getCacheBindings(project.id);
		const stateBindings = await getStateBindings(project.id);
		const fsBindings = await getFsBindings(project.id);
		const timerBindings = await getTimerBindings(project.id);
		const authBinding = await getAuthBinding(project.id);

		logger.info("Resolved via branch URL", {
			projectId: project.id,
			deploymentId: deployment.id,
			bindingCounts: {
				db: databaseBindings.length,
				queue: queueBindings.length,
				workflow: workflowBindings.length,
				cache: cacheBindings.length,
				state: stateBindings.length,
				fs: fsBindings.length,
				timer: timerBindings.length,
				auth: authBinding !== null,
			},
		});

		return {
			projectId: project.id,
			deploymentId: deployment.id,
			projectKind: project.kind,
			organizationId: project.organizationId,
			environmentVariables: enrichedEnvVars,
			databaseBindings:
				databaseBindings.length > 0 ? databaseBindings : undefined,
			queueBindings: queueBindings.length > 0 ? queueBindings : undefined,
			cacheBindings: cacheBindings.length > 0 ? cacheBindings : undefined,
			stateBindings: stateBindings.length > 0 ? stateBindings : undefined,
			fsBindings: fsBindings.length > 0 ? fsBindings : undefined,
			workflowBindings:
				workflowBindings.length > 0 ? workflowBindings : undefined,
			timerBindings: timerBindings.length > 0 ? timerBindings : undefined,
			authBinding: authBinding ?? undefined,
			ai: project.ai || undefined,
		};
	} else if (url.includes("--")) {
		// SHA-based lookup: baseurl--sha (exact URL match, SUCCESS status only)
		const deployment = await db.query.deployment.findFirst({
			where: { url: { eq: url }, status: { eq: DeploymentStatus.SUCCESS } },
		});

		if (!deployment) {
			throw new HTTPException(404, {
				message: "Deployment not found or not ready yet",
			});
		}

		const project = await db.query.project.findFirst({
			where: { id: { eq: deployment.projectId } },
		});

		if (!project) {
			throw new HTTPException(404, {
				message: "Project not found",
			});
		}

		const customDomainRecord = await db.query.customDomain.findFirst({
			where: {
				projectId: { eq: project.id },
				branch: { eq: deployment.branch },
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
		const queueBindings = await getQueueBindings(project.id);
		const workflowBindings = await getWorkflowBindings(project.id);
		const cacheBindings = await getCacheBindings(project.id);
		const stateBindings = await getStateBindings(project.id);
		const fsBindings = await getFsBindings(project.id);
		const timerBindings = await getTimerBindings(project.id);
		const authBinding = await getAuthBinding(project.id);

		logger.info("Resolved via SHA URL", {
			projectId: project.id,
			deploymentId: deployment.id,
			bindingCounts: {
				db: databaseBindings.length,
				queue: queueBindings.length,
				workflow: workflowBindings.length,
				cache: cacheBindings.length,
				state: stateBindings.length,
				fs: fsBindings.length,
				timer: timerBindings.length,
				auth: authBinding !== null,
			},
		});

		return {
			projectId: deployment.projectId,
			deploymentId: deployment.id,
			projectKind: project.kind,
			organizationId: project.organizationId,
			environmentVariables: enrichedEnvVars,
			databaseBindings:
				databaseBindings.length > 0 ? databaseBindings : undefined,
			queueBindings: queueBindings.length > 0 ? queueBindings : undefined,
			cacheBindings: cacheBindings.length > 0 ? cacheBindings : undefined,
			stateBindings: stateBindings.length > 0 ? stateBindings : undefined,
			fsBindings: fsBindings.length > 0 ? fsBindings : undefined,
			workflowBindings:
				workflowBindings.length > 0 ? workflowBindings : undefined,
			timerBindings: timerBindings.length > 0 ? timerBindings : undefined,
			authBinding: authBinding ?? undefined,
			ai: project.ai || undefined,
		};
	} else {
		// exact format; production deployment - use latestDeploymentId
		const project = await db.query.project.findFirst({
			where: { deploymentUrl: { eq: url } },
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
			where: { id: { eq: project.latestDeploymentId } },
		});

		if (!deployment) {
			throw new HTTPException(404, {
				message: "Deployment not found",
			});
		}

		const customDomainRecord = await db.query.customDomain.findFirst({
			where: {
				projectId: { eq: project.id },
				branch: { eq: deployment.branch },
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
		const queueBindings = await getQueueBindings(project.id);
		const workflowBindings = await getWorkflowBindings(project.id);
		const cacheBindings = await getCacheBindings(project.id);
		const stateBindings = await getStateBindings(project.id);
		const fsBindings = await getFsBindings(project.id);
		const timerBindings = await getTimerBindings(project.id);
		const authBinding = await getAuthBinding(project.id);

		logger.info("Resolved via production URL", {
			hostname: url,
			projectId: project.id,
			deploymentId: project.latestDeploymentId,
			bindingCounts: {
				db: databaseBindings.length,
				queue: queueBindings.length,
				workflow: workflowBindings.length,
				cache: cacheBindings.length,
				state: stateBindings.length,
				fs: fsBindings.length,
				timer: timerBindings.length,
				auth: authBinding !== null,
			},
		});

		return {
			projectId: project.id,
			deploymentId: project.latestDeploymentId,
			projectKind: project.kind,
			organizationId: project.organizationId,
			environmentVariables: enrichedEnvVars,
			databaseBindings:
				databaseBindings.length > 0 ? databaseBindings : undefined,
			queueBindings: queueBindings.length > 0 ? queueBindings : undefined,
			cacheBindings: cacheBindings.length > 0 ? cacheBindings : undefined,
			stateBindings: stateBindings.length > 0 ? stateBindings : undefined,
			fsBindings: fsBindings.length > 0 ? fsBindings : undefined,
			workflowBindings:
				workflowBindings.length > 0 ? workflowBindings : undefined,
			timerBindings: timerBindings.length > 0 ? timerBindings : undefined,
			authBinding: authBinding ?? undefined,
			ai: project.ai || undefined,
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
	databaseBindings?: DatabaseBinding[];
	queueBindings?: QueueBinding[];
	cacheBindings?: CacheBinding[];
	stateBindings?: StateBinding[];
	fsBindings?: FsBinding[];
	workflowBindings?: WorkflowBinding[];
	timerBindings?: TimerBinding[];
	authBinding?: AuthBinding;
	ai?: boolean;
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

	// Cache durations are configurable via environment variables
	const freshSeconds = process.env.DEPLOYMENT_RESOLVER_FRESH_SECONDS
		? Number(process.env.DEPLOYMENT_RESOLVER_FRESH_SECONDS)
		: 10;
	const staleSeconds = process.env.DEPLOYMENT_RESOLVER_STALE_SECONDS
		? Number(process.env.DEPLOYMENT_RESOLVER_STALE_SECONDS)
		: 20;

	return await getSWRCache(
		`deployment-resolver:${url.toLowerCase()}`,
		() => resolveDeploymentUncached(url),
		{
			freshSeconds,
			staleSeconds,
		},
	);
}

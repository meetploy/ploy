import { HTTPException } from "hono/http-exception";

import { getSWRCache } from "@meetploy/cache";
import {
	db,
	DeploymentStatus,
	DnsManagementMode,
	eq,
	sql,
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

interface ResolvedResult {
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
}

interface ProjectBindingsRow {
	[key: string]: unknown;
	commitSha: string | null;
	branch: string | null;
	envVars: { key: string; value: string }[] | null;
	databaseBindings: DatabaseBinding[] | null;
	queueBindings: QueueBinding[] | null;
	workflowBindings: WorkflowBinding[] | null;
	cacheBindings: CacheBinding[] | null;
	stateBindings: StateBinding[] | null;
	fsBindings: FsBinding[] | null;
	timerBindings: TimerBinding[] | null;
	authBinding: AuthBinding | null;
}

/**
 * Single SQL query that fetches deployment info + all bindings + env vars
 * for a given project and deployment. This replaces 10+ sequential queries
 * with one round-trip to the database using PostgreSQL JSON subqueries.
 */
async function getProjectBindings(
	projectId: string,
	deploymentId: string,
): Promise<ProjectBindingsRow> {
	const result = await db.execute<ProjectBindingsRow>(sql`
		SELECT
			(SELECT d.commit_sha FROM deployment d WHERE d.id = ${deploymentId}) AS "commitSha",
			(SELECT d.branch FROM deployment d WHERE d.id = ${deploymentId}) AS "branch",
			(SELECT COALESCE(json_agg(json_build_object(
				'key', ev.key,
				'value', ev.value
			)), '[]'::json)
			FROM environment_variable ev
			WHERE ev.project_id = ${projectId}) AS "envVars",

			(SELECT COALESCE(json_agg(json_build_object(
				'bindingName', pdb.binding_name,
				'databaseId', pdb.database_id
			)), '[]'::json)
			FROM project_database_binding pdb
			WHERE pdb.project_id = ${projectId}) AS "databaseBindings",

			(SELECT COALESCE(json_agg(json_build_object(
				'bindingName', pqb.binding_name,
				'queueId', pqb.queue_id,
				'queueName', COALESCE(q.name, '')
			)), '[]'::json)
			FROM project_queue_binding pqb
			LEFT JOIN queue q ON q.id = pqb.queue_id
			WHERE pqb.project_id = ${projectId}) AS "queueBindings",

			(SELECT COALESCE(json_agg(json_build_object(
				'bindingName', pwb.binding_name,
				'workflowId', pwb.workflow_id,
				'workflowName', COALESCE(w.name, '')
			)), '[]'::json)
			FROM project_workflow_binding pwb
			LEFT JOIN workflow w ON w.id = pwb.workflow_id
			WHERE pwb.project_id = ${projectId}) AS "workflowBindings",

			(SELECT COALESCE(json_agg(json_build_object(
				'bindingName', pcb.binding_name,
				'cacheId', pcb.cache_id,
				'cacheName', COALESCE(c.name, '')
			)), '[]'::json)
			FROM project_cache_binding pcb
			LEFT JOIN cache c ON c.id = pcb.cache_id
			WHERE pcb.project_id = ${projectId}) AS "cacheBindings",

			(SELECT COALESCE(json_agg(json_build_object(
				'bindingName', psb.binding_name,
				'stateId', psb.state_id,
				'stateName', COALESCE(s.name, '')
			)), '[]'::json)
			FROM project_state_binding psb
			LEFT JOIN state s ON s.id = psb.state_id
			WHERE psb.project_id = ${projectId}) AS "stateBindings",

			(SELECT COALESCE(json_agg(json_build_object(
				'bindingName', pfsb.binding_name,
				'fsId', pfsb.file_storage_id,
				'fsName', COALESCE(fs.name, '')
			)), '[]'::json)
			FROM project_file_storage_binding pfsb
			LEFT JOIN file_storage fs ON fs.id = pfsb.file_storage_id
			WHERE pfsb.project_id = ${projectId}) AS "fsBindings",

			(SELECT COALESCE(json_agg(json_build_object(
				'bindingName', ptb.binding_name,
				'timerId', ptb.timer_id,
				'timerName', COALESCE(t.name, '')
			)), '[]'::json)
			FROM project_timer_binding ptb
			LEFT JOIN timer t ON t.id = ptb.timer_id
			WHERE ptb.project_id = ${projectId}) AS "timerBindings",

			(SELECT json_build_object(
				'bindingName', pab.binding_name,
				'databaseId', pab.database_id,
				'jwtSecret', pab.jwt_secret
			)
			FROM project_auth_binding pab
			WHERE pab.project_id = ${projectId}
			LIMIT 1) AS "authBinding"
	`);

	// A bare SELECT with subqueries always returns exactly one row
	return result.rows[0];
}

/**
 * Build enriched environment variables from raw env vars, project metadata,
 * and deployment info. Pure function - no DB access.
 */
function buildEnvVars(
	rawEnvVars: Record<string, string>,
	project: {
		deploymentUrl: string;
		ployYamlEnv: Record<string, string> | null;
	},
	deployment: { commitSha: string; branch: string },
	customDomain?: string,
): Record<string, string> {
	// Merge ploy.yaml env vars into the environment.
	// Resolve $VAR references against project settings env vars,
	// then merge with project settings (project settings take precedence).
	let mergedEnvVars = rawEnvVars;
	if (project.ployYamlEnv) {
		const resolvedPloyEnv: Record<string, string> = {};
		for (const [key, value] of Object.entries(project.ployYamlEnv)) {
			if (value.startsWith("$")) {
				const refName = value.slice(1);
				const resolved =
					(refName in rawEnvVars ? rawEnvVars[refName] : undefined) ??
					process.env[refName];
				if (resolved !== undefined) {
					resolvedPloyEnv[key] = resolved;
				}
			} else {
				resolvedPloyEnv[key] = value;
			}
		}
		mergedEnvVars = {
			...resolvedPloyEnv,
			...rawEnvVars,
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

/**
 * Fetch all bindings in a single query, build enriched env vars,
 * and assemble the resolved result. Used by all resolution paths.
 */
async function resolveProjectBindings(
	project: {
		id: string;
		kind: "static" | "dynamic";
		organizationId: string;
		deploymentUrl: string;
		ployYamlEnv: Record<string, string> | null;
		ai: boolean | null;
	},
	deploymentId: string,
	opts: {
		customDomainId?: string;
		customDomain?: string;
		logContext: Record<string, unknown>;
	},
): Promise<ResolvedResult> {
	const bindings = await getProjectBindings(project.id, deploymentId);

	const rawEnvVars = (bindings.envVars ?? []).reduce<Record<string, string>>(
		(acc, v) => {
			acc[v.key] = v.value;
			return acc;
		},
		{},
	);

	const databaseBindings = bindings.databaseBindings ?? [];
	const queueBindings = bindings.queueBindings ?? [];
	const workflowBindings = bindings.workflowBindings ?? [];
	const cacheBindings = bindings.cacheBindings ?? [];
	const stateBindings = bindings.stateBindings ?? [];
	const fsBindings = bindings.fsBindings ?? [];
	const timerBindings = bindings.timerBindings ?? [];
	const authBinding = bindings.authBinding ?? null;

	const enrichedEnvVars =
		bindings.commitSha && bindings.branch
			? buildEnvVars(
					rawEnvVars,
					project,
					{ commitSha: bindings.commitSha, branch: bindings.branch },
					opts.customDomain,
				)
			: rawEnvVars;

	logger.info("Resolved deployment", {
		...opts.logContext,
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
		customDomainId: opts.customDomainId,
		environmentVariables:
			Object.keys(enrichedEnvVars).length > 0 ? enrichedEnvVars : undefined,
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
		ai: project.ai ?? undefined,
	};
}

async function resolveViaOrganizationDomain(
	url: string,
): Promise<ResolvedResult | null> {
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

		return await resolveProjectBindings(project, deploymentId, {
			customDomain: url,
			logContext: {
				via: "organization domain",
				domain: url,
				orgDomain: testApex,
				subdomain,
			},
		});
	}

	return null;
}

async function resolveDeploymentUncached(url: string): Promise<ResolvedResult> {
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

		return await resolveProjectBindings(project, project.latestDeploymentId, {
			customDomainId: customDomainRecord.id,
			customDomain: customDomainRecord.domain,
			logContext: { via: "custom domain", domain: url },
		});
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

		const branchCustomDomain = await db.query.customDomain.findFirst({
			where: {
				projectId: { eq: project.id },
				branch: { eq: deployment.branch },
				verified: true,
			},
		});

		return await resolveProjectBindings(project, deployment.id, {
			customDomain: branchCustomDomain?.domain,
			logContext: { via: "branch URL" },
		});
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

		const shaCustomDomain = await db.query.customDomain.findFirst({
			where: {
				projectId: { eq: project.id },
				branch: { eq: deployment.branch },
				verified: true,
			},
		});

		return await resolveProjectBindings(project, deployment.id, {
			customDomain: shaCustomDomain?.domain,
			logContext: { via: "SHA URL" },
		});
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

		const prodCustomDomain = await db.query.customDomain.findFirst({
			where: {
				projectId: { eq: project.id },
				branch: { eq: deployment.branch },
				verified: true,
			},
		});

		return await resolveProjectBindings(project, project.latestDeploymentId, {
			customDomain: prodCustomDomain?.domain,
			logContext: { via: "production URL", hostname: url },
		});
	}
}

export async function resolveDeployment(url: string): Promise<ResolvedResult> {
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

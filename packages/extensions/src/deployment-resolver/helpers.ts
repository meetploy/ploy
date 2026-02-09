/**
 * Shared helper functions for deployment resolver plugins.
 * These are extracted to be reusable by both default and extended plugins.
 */

import { db, DeploymentStatus } from "@meetploy/db";
import { constructPloyUrls, substituteEnvVars } from "@meetploy/shared";

import type {
	AuthBinding,
	DatabaseBinding,
	QueueBinding,
	ResolvedDeployment,
	WorkflowBinding,
} from "../types.js";

export async function getEnvironmentVariables(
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

export async function getDatabaseBindings(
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

export async function getQueueBindings(
	projectId: string,
): Promise<QueueBinding[]> {
	const bindings = await db.query.projectQueueBinding.findMany({
		where: {
			projectId,
		},
		with: {
			queue: true,
		},
	});

	return bindings.map((b) => ({
		bindingName: b.bindingName,
		queueId: b.queueId,
		queueName: b.queue?.name || "",
	}));
}

export async function getWorkflowBindings(
	projectId: string,
): Promise<WorkflowBinding[]> {
	const bindings = await db.query.projectWorkflowBinding.findMany({
		where: {
			projectId,
		},
		with: {
			workflow: true,
		},
	});

	return bindings.map((b) => ({
		bindingName: b.bindingName,
		workflowId: b.workflowId,
		workflowName: b.workflow?.name || "",
	}));
}

export async function getAuthBinding(
	projectId: string,
): Promise<AuthBinding | null> {
	const binding = await db.query.projectAuthBinding.findFirst({
		where: {
			projectId,
		},
	});

	if (!binding) {
		return null;
	}

	return {
		bindingName: binding.bindingName,
		databaseId: binding.databaseId,
		jwtSecret: binding.jwtSecret,
	};
}

export async function enrichWithPloyUrls(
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
	const ployUrls = constructPloyUrls(
		project.deploymentUrl,
		deployment.commitSha,
		deployment.branch,
		customDomainSuffix,
		customDomain,
	);

	// Substitute $PLOY_* variables in user environment variables and add PLOY URLs
	const substitutedEnvVars = substituteEnvVars(environmentVariables, ployUrls);
	return {
		...substitutedEnvVars,
		PLOY_URL: ployUrls.url,
		PLOY_SHA_URL: ployUrls.shaUrl,
		PLOY_BRANCH_URL: ployUrls.branchUrl,
		PLOY_LIVE_URL: ployUrls.liveUrl,
	};
}

export async function buildResolvedDeployment(
	project: { id: string; kind: "static" | "dynamic"; organizationId: string; ai: boolean | null },
	deploymentId: string,
	hostname: string,
	customDomainId?: string,
): Promise<ResolvedDeployment> {
	const environmentVariables = await getEnvironmentVariables(project.id);
	const enrichedEnvVars = await enrichWithPloyUrls(
		environmentVariables,
		project.id,
		deploymentId,
		hostname,
	);
	const databaseBindings = await getDatabaseBindings(project.id);
	const queueBindings = await getQueueBindings(project.id);
	const workflowBindings = await getWorkflowBindings(project.id);
	const authBinding = await getAuthBinding(project.id);

	return {
		projectId: project.id,
		deploymentId,
		projectKind: project.kind,
		organizationId: project.organizationId,
		customDomainId,
		environmentVariables: enrichedEnvVars,
		databaseBindings: databaseBindings.length > 0 ? databaseBindings : undefined,
		queueBindings: queueBindings.length > 0 ? queueBindings : undefined,
		workflowBindings: workflowBindings.length > 0 ? workflowBindings : undefined,
		authBinding: authBinding ?? undefined,
		ai: project.ai || undefined,
	};
}

/**
 * Get the latest deployment for a branch
 */
export async function getLatestBranchDeployment(
	projectId: string,
	sanitizedBranch: string,
): Promise<string | null> {
	const deployment = await db.query.deployment.findFirst({
		where: {
			projectId,
			sanitizedBranch,
			status: DeploymentStatus.SUCCESS,
		},
		orderBy: (deployment, { desc }) => [desc(deployment.createdAt)],
	});

	return deployment?.id ?? null;
}

/**
 * Get the custom domain for a verified domain
 */
export async function getVerifiedCustomDomainForBranch(
	projectId: string,
	branch: string,
): Promise<string | null> {
	const customDomainRecord = await db.query.customDomain.findFirst({
		where: {
			projectId,
			branch,
			verified: true,
		},
	});

	return customDomainRecord?.domain ?? null;
}

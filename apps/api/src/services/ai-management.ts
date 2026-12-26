import { HTTPException } from "hono/http-exception";

import { assertOrganizationManager } from "@/middleware/organization-role.js";

import { db, ProjectStatus, sql, tables } from "@meetploy/db";
import { projectLogsOff } from "@meetploy/db/anonymous-rows";
import { isPaidPlan, createAIToken } from "@meetploy/shared";
import {
	issueAIDelegation,
	revokeAIDelegation,
	proxyAIRequest,
} from "@meetploy/tools";

export interface ManagedAIDelegationInput {
	deploymentId?: string;
	tenantId: string;
	taskId: string;
	models: string[];
	ttlSeconds: number;
	maxRequests?: number;
	rate?: { requests: number; windowSeconds: number };
}

async function assertAIProjectManager(
	userId: string,
	orgId: string,
	projectId: string,
) {
	const membership = await assertOrganizationManager(userId, orgId);
	const project = await db.query.project.findFirst({
		where: {
			id: projectId,
			organizationId: orgId,
			status: { ne: ProjectStatus.DELETED },
		},
		columns: { id: true, ai: true, requestLogs: true },
	});
	if (!project) {
		throw new HTTPException(404, {
			message: "Project not found in this organization",
		});
	}
	return { project, organization: membership.organization! };
}

export async function issueManagedAIDelegation(
	userId: string,
	orgId: string,
	projectId: string,
	input: ManagedAIDelegationInput,
	sessionExpiresAt: number,
) {
	const { project, organization } = await assertAIProjectManager(
		userId,
		orgId,
		projectId,
	);
	if (!project.ai) {
		throw new HTTPException(403, {
			message: "AI is not enabled for this project",
		});
	}
	if (!isPaidPlan(organization.plan)) {
		throw new HTTPException(403, { message: "AI service requires a Pro plan" });
	}
	if (!Number.isFinite(sessionExpiresAt) || sessionExpiresAt <= Date.now()) {
		throw new HTTPException(401, { message: "Session expired" });
	}
	if (input.deploymentId !== undefined) {
		const deployment = await db.query.deployment.findFirst({
			where: { id: input.deploymentId, projectId: project.id },
			columns: { id: true },
		});
		if (!deployment) {
			throw new HTTPException(404, {
				message: "Deployment not found in this project",
			});
		}
	}
	const result = await issueAIDelegation(
		{
			typ: "ai",
			projectId: project.id,
			deploymentId: input.deploymentId,
			exp: sessionExpiresAt,
		},
		{ ...input },
		projectLogsOff(project),
	);
	if (result instanceof Response) {
		throw new HTTPException(400, {
			message: "Invalid AI delegation scope or token size",
		});
	}
	return result;
}

export async function revokeManagedAIDelegation(
	userId: string,
	orgId: string,
	projectId: string,
	grantId: string,
): Promise<{ revoked: true }> {
	const { project } = await assertAIProjectManager(userId, orgId, projectId);
	if (!(await revokeAIDelegation(project.id, grantId))) {
		throw new HTTPException(404, { message: "AI delegation not found" });
	}
	return { revoked: true };
}
export async function configureManagedAI(
	userId: string,
	orgId: string,
	projectId: string,
	enabled: boolean,
): Promise<{ projectId: string; enabled: boolean }> {
	const { project, organization } = await assertAIProjectManager(
		userId,
		orgId,
		projectId,
	);
	if (enabled && !isPaidPlan(organization.plan)) {
		throw new HTTPException(403, {
			message: "AI service requires a Pro plan; no plan was changed",
		});
	}
	await db
		.update(tables.project)
		.set({ ai: enabled })
		.where(
			sql`${tables.project.id} = ${project.id} AND ${tables.project.organizationId} = ${orgId}`,
		);
	return { projectId: project.id, enabled };
}
export async function getManagedAIModels(
	userId: string,
	orgId: string,
	projectId: string,
): Promise<Record<string, unknown>> {
	const { project, organization } = await assertAIProjectManager(
		userId,
		orgId,
		projectId,
	);
	if (!project.ai || !isPaidPlan(organization.plan)) {
		throw new HTTPException(403, {
			message: "AI must be enabled on an eligible project",
		});
	}
	const token = await createAIToken(project.id, undefined, 30_000);
	const response = await proxyAIRequest(
		new Request("https://ai.internal/ai/v1/models", {
			headers: { authorization: `Bearer ${token}` },
		}),
	);
	if (!response.ok) {
		await response.body?.cancel();
		throw new HTTPException(502, {
			message: `AI model catalog unavailable (gateway status ${String(response.status)})`,
		});
	}
	const catalog: unknown = await response.json();
	if (!catalog || typeof catalog !== "object" || Array.isArray(catalog)) {
		throw new HTTPException(502, { message: "Invalid AI model catalog" });
	}
	return catalog as Record<string, unknown>;
}

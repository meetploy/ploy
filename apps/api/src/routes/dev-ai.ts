import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { assertOrganizationActive } from "@/lib/billing.js";
import {
	DEV_AI_SANDBOX_BRANCH,
	DEV_AI_SANDBOX_COMMIT_MESSAGE,
	DEV_AI_SANDBOX_COMMIT_SHA,
	DEV_AI_SANDBOX_DESCRIPTION,
	DEV_AI_SANDBOX_NAME,
	getDevAiSandboxDeploymentInstanceUrl,
	getDevAiSandboxDeploymentUrl,
} from "@/utils/dev-ai-sandbox.js";

import {
	db,
	DeploymentStatus,
	OrganizationRole,
	ProjectKind,
	ProjectStatus,
	ProjectVisibility,
	tables,
} from "@meetploy/db";
import { createAIToken, isPaidPlan } from "@meetploy/shared";

import type { ServerTypes } from "@/vars.js";

export const devAiRoutes = new OpenAPIHono<ServerTypes>();
const DEV_AI_TOKEN_TTL_MS = 60 * 60 * 1000;

const resolveDevAiBindingRoute = createRoute({
	method: "post",
	path: "/resolve-ai-binding",
	request: {
		body: {
			content: {
				"application/json": {
					schema: z
						.object({
							projectId: z.string().min(1).optional(),
							repositoryFullName: z.string().min(1).optional(),
							baseDirectory: z.string().nullable().optional(),
						})
						.refine(
							(body) =>
								typeof body.projectId === "string" ||
								typeof body.repositoryFullName === "string",
							{
								message:
									"Either projectId or repositoryFullName must be provided",
							},
						),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						projectId: z.string(),
						baseUrl: z.string().url(),
						token: z.string(),
						expiresAt: z.string().datetime(),
					}),
				},
			},
			description: "Resolved development AI binding for the local checkout",
		},
	},
});

function normalizeBaseDirectory(
	value: string | null | undefined,
): string | null {
	if (!value) {
		return null;
	}

	const normalized = value
		.replace(/\\/g, "/")
		.replace(/^\.\/+/, "")
		.replace(/\/+$/, "");
	return normalized === "" || normalized === "." ? null : normalized;
}

function buildNoMatchMessage(
	repositoryFullName: string,
	baseDirectory: string | null,
): string {
	return baseDirectory === null
		? `No Ploy project matched ${repositoryFullName} at the repository root`
		: `No Ploy project matched ${repositoryFullName} in ${baseDirectory}`;
}

async function findProjectMatchForCheckout(
	orgIds: string[],
	repositoryFullName: string,
	baseDirectory: string | null,
) {
	const repository = await db.query.repository.findFirst({
		where: {
			fullName: repositoryFullName,
		},
		columns: {
			id: true,
		},
	});

	if (!repository) {
		return null;
	}

	const candidateProjects = await db.query.project.findMany({
		where: {
			organizationId: { in: orgIds },
			repositoryId: repository.id,
		},
		with: {
			organization: true,
			repository: true,
		},
	});

	const matches = candidateProjects.filter((candidateProject) => {
		if (candidateProject.status === ProjectStatus.DELETED) {
			return false;
		}
		if (candidateProject.repository?.fullName !== repositoryFullName) {
			return false;
		}
		return (
			normalizeBaseDirectory(candidateProject.baseDirectory) === baseDirectory
		);
	});

	if (matches.length > 1) {
		throw new HTTPException(409, {
			message: `Multiple Ploy projects matched this checkout: ${matches.map((candidateProject) => candidateProject.id).join(", ")}`,
		});
	}

	return matches[0] ?? null;
}

async function ensureDevSandboxProject(organizationId: string) {
	await assertOrganizationActive(organizationId);
	const deploymentUrl = getDevAiSandboxDeploymentUrl(organizationId);
	const existingProject = await db.query.project.findFirst({
		where: {
			organizationId,
			deploymentUrl,
			status: { ne: ProjectStatus.DELETED },
		},
		with: {
			organization: true,
		},
	});

	if (existingProject) {
		return existingProject;
	}

	const [project] = await db
		.insert(tables.project)
		.values({
			name: DEV_AI_SANDBOX_NAME,
			description: DEV_AI_SANDBOX_DESCRIPTION,
			organizationId,
			visibility: ProjectVisibility.PRIVATE,
			kind: ProjectKind.DYNAMIC,
			deploymentUrl,
			ai: true,
			logLevel: "info",
		})
		.returning();

	const sandboxProject = await db.query.project.findFirst({
		where: {
			id: project.id,
		},
		with: {
			organization: true,
		},
	});

	if (!sandboxProject) {
		throw new HTTPException(500, {
			message: "Failed to create local development AI sandbox project",
		});
	}

	return sandboxProject;
}

async function ensureDevSandboxDeployment(
	projectId: string,
	projectDeploymentUrl: string,
) {
	const existingDeployment = await db.query.deployment.findFirst({
		where: {
			projectId,
			branch: DEV_AI_SANDBOX_BRANCH,
			commitSha: DEV_AI_SANDBOX_COMMIT_SHA,
		},
	});

	if (existingDeployment) {
		return existingDeployment;
	}

	const [deployment] = await db
		.insert(tables.deployment)
		.values({
			projectId,
			commitSha: DEV_AI_SANDBOX_COMMIT_SHA,
			commitMessage: DEV_AI_SANDBOX_COMMIT_MESSAGE,
			branch: DEV_AI_SANDBOX_BRANCH,
			sanitizedBranch: DEV_AI_SANDBOX_BRANCH,
			status: DeploymentStatus.SUCCESS,
			url: getDevAiSandboxDeploymentInstanceUrl(projectDeploymentUrl),
			startedAt: new Date(),
			completedAt: new Date(),
		})
		.returning();

	return deployment;
}

devAiRoutes.openapi(resolveDevAiBindingRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const body = c.req.valid("json");
	const baseDirectory = normalizeBaseDirectory(body.baseDirectory);
	const apiUrl = process.env.API_URL ?? new URL(c.req.url).origin;

	const userOrgs = await db.query.userOrganization.findMany({
		where: { userId: user.id },
		with: { organization: true },
	});

	const orgIds = userOrgs
		.filter(
			(
				uo,
			): uo is typeof uo & {
				organization: NonNullable<typeof uo.organization>;
			} => uo.organization !== null,
		)
		.map((uo) => uo.organization.id);

	if (orgIds.length === 0) {
		throw new HTTPException(404, {
			message:
				typeof body.projectId === "string"
					? `No Ploy project matched ${body.projectId}`
					: buildNoMatchMessage(
							body.repositoryFullName ?? "unknown",
							baseDirectory,
						),
		});
	}

	let targetOrganizationId: string | null = null;

	if (typeof body.projectId === "string") {
		const selectedProject = await db.query.project.findFirst({
			where: {
				id: body.projectId,
				organizationId: { in: orgIds },
			},
			with: {
				organization: true,
				repository: true,
			},
		});

		if (!selectedProject || selectedProject.status === ProjectStatus.DELETED) {
			throw new HTTPException(404, {
				message: `No Ploy project matched ${body.projectId}`,
			});
		}

		targetOrganizationId = selectedProject.organizationId;
	} else {
		const repositoryFullName = body.repositoryFullName;
		if (typeof repositoryFullName !== "string") {
			throw new HTTPException(400, {
				message:
					"repositoryFullName is required when projectId is not provided",
			});
		}

		const matchedProject = await findProjectMatchForCheckout(
			orgIds,
			repositoryFullName,
			baseDirectory,
		);
		targetOrganizationId = matchedProject?.organizationId ?? null;

		if (!targetOrganizationId) {
			const proOrganizations = userOrgs.filter(
				(
					userOrganization,
				): userOrganization is typeof userOrganization & {
					organization: NonNullable<typeof userOrganization.organization>;
				} =>
					userOrganization.organization !== null &&
					isPaidPlan(userOrganization.organization.plan),
			);

			if (proOrganizations.length === 1) {
				targetOrganizationId = proOrganizations[0].organization.id;
			} else if (orgIds.length === 1) {
				targetOrganizationId = orgIds[0] ?? null;
			} else {
				throw new HTTPException(409, {
					message: `${buildNoMatchMessage(repositoryFullName, baseDirectory)}. Multiple organizations are available, so set PLOY_DEV_AI_PROJECT_ID to choose which organization's local dev AI sandbox to use.`,
				});
			}
		}
	}

	if (!targetOrganizationId) {
		throw new HTTPException(404, {
			message: "Organization not found",
		});
	}

	const targetOrganization = userOrgs.find(
		(
			userOrganization,
		): userOrganization is typeof userOrganization & {
			organization: NonNullable<typeof userOrganization.organization>;
		} =>
			userOrganization.organization !== null &&
			userOrganization.organization.id === targetOrganizationId,
	)?.organization;
	if (!targetOrganization) {
		throw new HTTPException(404, {
			message: "Organization not found",
		});
	}

	const targetMembership = userOrgs.find(
		(userOrganization) =>
			userOrganization.organizationId === targetOrganizationId,
	);
	if (targetMembership?.role === OrganizationRole.VIEWER) {
		throw new HTTPException(403, {
			message: "Viewers cannot use AI in local dev for this organization",
		});
	}

	if (!isPaidPlan(targetOrganization.plan)) {
		throw new HTTPException(403, {
			message:
				"AI service requires a Pro plan. Please upgrade this organization before using AI in local dev.",
		});
	}

	const project = await ensureDevSandboxProject(targetOrganizationId);
	const deployment = await ensureDevSandboxDeployment(
		project.id,
		project.deploymentUrl,
	);

	const expiresAt = new Date(Date.now() + DEV_AI_TOKEN_TTL_MS);
	const token = await createAIToken(
		project.id,
		deployment.id,
		DEV_AI_TOKEN_TTL_MS,
	);

	return c.json({
		projectId: project.id,
		baseUrl: new URL("/ai/v1", apiUrl).toString(),
		token,
		expiresAt: expiresAt.toISOString(),
	});
});

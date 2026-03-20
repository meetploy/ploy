import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { db, OrganizationPlan, ProjectStatus } from "@meetploy/db";
import { createAIToken } from "@meetploy/shared";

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

devAiRoutes.openapi(resolveDevAiBindingRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const body = c.req.valid("json");
	const baseDirectory = normalizeBaseDirectory(body.baseDirectory);
	const apiUrl = process.env.API_URL ?? "https://api.meetploy.com";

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
					: baseDirectory === null
						? `No Ploy project matched ${body.repositoryFullName} at the repository root`
						: `No Ploy project matched ${body.repositoryFullName} in ${baseDirectory}`,
		});
	}

	let targetProjectId: string | null = null;

	if (typeof body.projectId === "string") {
		const project = await db.query.project.findFirst({
			where: {
				id: body.projectId,
				organizationId: { in: orgIds },
			},
			with: {
				organization: true,
				repository: true,
			},
		});

		if (!project || project.status === ProjectStatus.DELETED) {
			throw new HTTPException(404, {
				message: `No Ploy project matched ${body.projectId}`,
			});
		}

		targetProjectId = project.id;
	} else {
		const repositoryFullName = body.repositoryFullName;
		if (typeof repositoryFullName !== "string") {
			throw new HTTPException(400, {
				message:
					"repositoryFullName is required when projectId is not provided",
			});
		}

		const repository = await db.query.repository.findFirst({
			where: {
				fullName: repositoryFullName,
			},
			columns: {
				id: true,
			},
		});

		if (!repository) {
			throw new HTTPException(404, {
				message:
					baseDirectory === null
						? `No Ploy project matched ${repositoryFullName} at the repository root`
						: `No Ploy project matched ${repositoryFullName} in ${baseDirectory}`,
			});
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

		if (matches.length === 0) {
			throw new HTTPException(404, {
				message:
					baseDirectory === null
						? `No Ploy project matched ${repositoryFullName} at the repository root`
						: `No Ploy project matched ${repositoryFullName} in ${baseDirectory}`,
			});
		}

		if (matches.length > 1) {
			throw new HTTPException(409, {
				message: `Multiple Ploy projects matched this checkout: ${matches.map((candidateProject) => candidateProject.id).join(", ")}`,
			});
		}

		const [matchedProject] = matches;
		targetProjectId = matchedProject?.id ?? null;
	}

	if (!targetProjectId) {
		throw new HTTPException(404, {
			message: "Project not found",
		});
	}

	const project = await db.query.project.findFirst({
		where: {
			id: targetProjectId,
			organizationId: { in: orgIds },
		},
		with: {
			organization: true,
			repository: true,
		},
	});

	if (!project || project.status === ProjectStatus.DELETED) {
		throw new HTTPException(404, {
			message: "Project not found",
		});
	}

	if (!project.ai) {
		throw new HTTPException(400, {
			message:
				"AI is not enabled for this project yet. Deploy the project with ai: true before using remote AI bindings in local dev.",
		});
	}

	if (project.organization?.plan !== OrganizationPlan.PRO) {
		throw new HTTPException(403, {
			message:
				"AI service requires a Pro plan. Please upgrade this organization before using AI in local dev.",
		});
	}

	const expiresAt = new Date(Date.now() + DEV_AI_TOKEN_TTL_MS);
	const token = await createAIToken(project.id, undefined, DEV_AI_TOKEN_TTL_MS);

	return c.json({
		projectId: project.id,
		baseUrl: new URL("/ai/v1", apiUrl).toString(),
		token,
		expiresAt: expiresAt.toISOString(),
	});
});

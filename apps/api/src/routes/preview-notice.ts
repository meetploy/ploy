import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { assertOrganizationManager } from "@/middleware/organization-role.js";
import { getOrganizationRole } from "@/services/repository-access.js";

import {
	and,
	db,
	DeploymentProtection,
	DeploymentStatus,
	eq,
	EnvironmentVariableKind,
	ProjectKind,
	ProjectStatus,
	tables,
} from "@meetploy/db";
import { canManageOrganization } from "@meetploy/shared";

import type { ServerTypes } from "@/vars.js";

export const previewNotice = new OpenAPIHono<ServerTypes>();

const reachSchema = z.enum([
	"database",
	"databases",
	"files",
	"state",
	"cache",
	"auth",
	"secrets",
	"environment",
]);

const noticeSchema = z.object({
	hasPreviews: z.boolean().openapi({
		description:
			"Whether a branch other than the default one was deployed. Without one, the public URLs are the commit URLs of older versions.",
	}),
	reaches: z.array(reachSchema).openapi({
		description: "Production resources those deployments run with.",
	}),
	hasCustomDomain: z.boolean().openapi({
		description: "Whether a verified domain serves the default branch.",
	}),
});

const errorSchema = z.object({ message: z.string() });
const projectParams = z.object({ id: z.string() });
const managerErrors = {
	403: {
		content: { "application/json": { schema: errorSchema } },
		description: "Only owners and admins can do this.",
	},
	404: {
		content: { "application/json": { schema: errorSchema } },
		description: "Project not found.",
	},
};

async function hasSuccessfulDeployment(
	projectId: string,
	exceptBranch?: string,
): Promise<boolean> {
	return !!(await db.query.deployment.findFirst({
		where: {
			projectId: { eq: projectId },
			status: { eq: DeploymentStatus.SUCCESS },
			...(exceptBranch ? { branch: { ne: exceptBranch } } : {}),
		},
		columns: { id: true },
	}));
}

async function assertProjectManager(userId: string, projectId: string) {
	const project = await db.query.project.findFirst({
		where: { id: { eq: projectId }, status: { ne: ProjectStatus.DELETED } },
		columns: { organizationId: true },
	});
	if (!project) {
		throw new HTTPException(404, { message: "Project not found" });
	}
	await assertOrganizationManager(userId, project.organizationId);
}

const getPreviewNotice = createRoute({
	method: "get",
	path: "/{id}/preview-notice",
	description:
		"What the public previews of a project can reach. Null when there is nothing to tell this user: previews are private already, nothing is deployed, the user dismissed the notice, or cannot change the setting.",
	request: { params: projectParams },
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ notice: noticeSchema.nullable() }),
				},
			},
			description: "The notice to show, if any.",
		},
		404: managerErrors[404],
	},
});

previewNotice.openapi(getPreviewNotice, async (c) => {
	const user = c.get("user")!;
	const { id } = c.req.valid("param");

	const project = await db.query.project.findFirst({
		where: { id: { eq: id }, status: { ne: ProjectStatus.DELETED } },
		columns: {
			id: true,
			kind: true,
			organizationId: true,
			deploymentProtection: true,
		},
	});
	const role = project
		? await getOrganizationRole(user.id, project.organizationId)
		: null;
	if (!project || !role) {
		throw new HTTPException(404, { message: "Project not found" });
	}
	if (
		project.deploymentProtection !== DeploymentProtection.NONE ||
		!canManageOrganization(role)
	) {
		return c.json({ notice: null }, 200);
	}

	const [dismissal, isDeployed, details] = await Promise.all([
		db.query.previewNoticeDismissal.findFirst({
			where: { projectId: { eq: id }, userId: { eq: user.id } },
			columns: { projectId: true },
		}),
		hasSuccessfulDeployment(id),
		db.query.project.findFirst({
			where: { id: { eq: id } },
			columns: { id: true },
			with: {
				repository: { columns: { defaultBranch: true } },
				databaseBindings: { columns: { databaseId: true } },
				fileStorageBindings: { columns: { id: true } },
				stateBindings: { columns: { id: true } },
				cacheBindings: { columns: { id: true } },
				authBinding: {
					columns: {
						databaseId: true,
						schemaReady: true,
						previewsEnabled: true,
					},
				},
				environmentVariables: { columns: { kind: true } },
				customDomains: { columns: { branch: true, verified: true } },
			},
		}),
	]);
	if (dismissal || !isDeployed || !details) {
		return c.json({ notice: null }, 200);
	}

	const defaultBranch = details.repository?.defaultBranch;
	const hasPreviews = defaultBranch
		? await hasSuccessfulDeployment(id, defaultBranch)
		: false;

	// Mirrors canUseProductionAuth in apps/internal: older versions of the
	// default branch always have the sign-in data, previews only when enabled.
	const auth = details.authBinding;
	const reachesAuth =
		auth?.schemaReady === true && (!hasPreviews || auth.previewsEnabled);
	const databases = new Set(
		details.databaseBindings
			.map((binding) => binding.databaseId)
			.filter((databaseId) => reachesAuth || databaseId !== auth?.databaseId),
	);
	const reaches: z.infer<typeof reachSchema>[] = [];
	// Any successful worker in the set described by the notice can reach
	// bindings. Only legacy deployments inherit the current project kind.
	const worker = await db.query.deployment.findFirst({
		where: {
			projectId: { eq: id },
			status: { eq: DeploymentStatus.SUCCESS },
			...(hasPreviews && defaultBranch
				? { branch: { ne: defaultBranch } }
				: {}),
			OR:
				project.kind === ProjectKind.DYNAMIC
					? [{ kind: ProjectKind.DYNAMIC }, { kind: { isNull: true } }]
					: [{ kind: ProjectKind.DYNAMIC }],
		},
		columns: { id: true },
	});
	if (worker) {
		if (databases.size > 0) {
			reaches.push(databases.size === 1 ? "database" : "databases");
		}
		if (details.fileStorageBindings.length > 0) {
			reaches.push("files");
		}
		if (details.stateBindings.length > 0) {
			reaches.push("state");
		}
		if (details.cacheBindings.length > 0) {
			reaches.push("cache");
		}
		if (reachesAuth) {
			reaches.push("auth");
		}
		if (details.environmentVariables.length > 0) {
			reaches.push(
				details.environmentVariables.some(
					(variable) => variable.kind === EnvironmentVariableKind.SECRET,
				)
					? "secrets"
					: "environment",
			);
		}
	}

	return c.json(
		{
			notice: {
				hasPreviews,
				reaches,
				hasCustomDomain: details.customDomains.some(
					(domain) => domain.verified && domain.branch === defaultBranch,
				),
			},
		},
		200,
	);
});

const dismissPreviewNotice = createRoute({
	method: "post",
	path: "/{id}/preview-notice/dismiss",
	description:
		"Stop showing the public previews notice of this project to the current user. Owners and admins only.",
	request: { params: projectParams },
	responses: {
		200: {
			content: {
				"application/json": { schema: z.object({ notice: z.null() }) },
			},
			description: "Dismissed.",
		},
		...managerErrors,
	},
});

previewNotice.openapi(dismissPreviewNotice, async (c) => {
	const user = c.get("user")!;
	const { id } = c.req.valid("param");
	await assertProjectManager(user.id, id);
	await db
		.insert(tables.previewNoticeDismissal)
		.values({ projectId: id, userId: user.id })
		.onConflictDoNothing();
	return c.json({ notice: null }, 200);
});

const makePreviewsPrivate = createRoute({
	method: "post",
	path: "/{id}/preview-notice/make-private",
	description:
		"Switch a project with public deployments to private previews. A project that is private in any way keeps its setting. Owners and admins only.",
	request: { params: projectParams },
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						deploymentProtection: z.enum(["none", "previews", "all"]),
					}),
				},
			},
			description: "The setting that applies now.",
		},
		...managerErrors,
	},
});

previewNotice.openapi(makePreviewsPrivate, async (c) => {
	const user = c.get("user")!;
	const { id } = c.req.valid("param");
	await assertProjectManager(user.id, id);
	// Only from public: a dashboard tab that is still open must not weaken a
	// project someone else has made fully private in the meantime.
	await db
		.update(tables.project)
		.set({ deploymentProtection: DeploymentProtection.PREVIEWS })
		.where(
			and(
				eq(tables.project.id, id),
				eq(tables.project.deploymentProtection, DeploymentProtection.NONE),
			),
		);
	const project = await db.query.project.findFirst({
		where: { id: { eq: id }, status: { ne: ProjectStatus.DELETED } },
		columns: { deploymentProtection: true },
	});
	if (!project) {
		throw new HTTPException(404, { message: "Project not found" });
	}
	return c.json({ deploymentProtection: project.deploymentProtection }, 200);
});

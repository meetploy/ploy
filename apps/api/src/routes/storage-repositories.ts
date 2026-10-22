import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import {
	assertOrganizationManager,
	assertOrganizationMember,
} from "@/middleware/organization-role.js";
import {
	assertPloyGitEnabled,
	getOrganizationRole,
} from "@/services/repository-access.js";
import { createPloyRepository } from "@/services/storage-repository.js";
import {
	repositorySchema,
	serializeRepository,
} from "@/utils/repository-dto.js";

import {
	db,
	eq,
	ProjectStatus,
	RepositoryProvider,
	tables,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";
import { getPloyGitBackend } from "@meetploy/source";

import type { ServerTypes } from "@/vars.js";

export const storageRepositories = new OpenAPIHono<ServerTypes>();

const errorSchema = z.object({ message: z.string() });
const notFound = {
	content: { "application/json": { schema: errorSchema } },
	description: "Repository or organization not found.",
};
const unavailable = {
	content: { "application/json": { schema: errorSchema } },
	description: "Ploy Git is not enabled.",
};

const ployRepositorySchema = repositorySchema.extend({
	connected: z.boolean(),
});

async function assertMember(userId: string, organizationId: string) {
	if (!(await getOrganizationRole(userId, organizationId))) {
		throw new HTTPException(404, { message: "Organization not found" });
	}
}

async function loadPloyRepository(
	organizationId: string,
	repositoryId: string,
) {
	const repository = await db.query.repository.findFirst({
		where: {
			id: { eq: repositoryId },
			provider: { eq: RepositoryProvider.PLOY },
			organizationId: { eq: organizationId },
		},
		with: {
			projects: {
				where: { status: { ne: ProjectStatus.DELETED } },
			},
		},
	});
	if (!repository) {
		throw new HTTPException(404, { message: "Repository not found" });
	}
	return repository;
}

const listRoute = createRoute({
	method: "get",
	path: "/{orgId}/repositories",
	request: {
		params: z.object({ orgId: z.string() }),
		query: z.object({ provider: z.enum(["ploy"]).optional() }),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ repositories: z.array(ployRepositorySchema) }),
				},
			},
			description: "The organization's Ploy Git repositories.",
		},
		404: notFound,
	},
});

storageRepositories.openapi(listRoute, async (c) => {
	const user = c.get("user")!;
	const { orgId } = c.req.valid("param");
	await assertMember(user.id, orgId);

	const repositories = await db.query.repository.findMany({
		where: {
			provider: { eq: RepositoryProvider.PLOY },
			organizationId: { eq: orgId },
		},
		with: {
			projects: {
				where: { status: { eq: ProjectStatus.ACTIVE } },
				columns: { id: true },
			},
		},
		orderBy: (repository, { desc }) => [desc(repository.createdAt)],
	});

	return c.json(
		{
			repositories: repositories.map((repository) => ({
				...serializeRepository(repository),
				connected: repository.projects.length > 0,
			})),
		},
		200,
	);
});

const createRepositoryRoute = createRoute({
	method: "post",
	path: "/{orgId}/repositories",
	request: {
		params: z.object({ orgId: z.string() }),
		body: {
			content: {
				"application/json": {
					schema: z.object({
						name: z.string().min(1).max(100),
						defaultBranch: z.string().min(1).max(200).optional(),
					}),
				},
			},
		},
	},
	responses: {
		201: {
			content: {
				"application/json": {
					schema: z.object({ repository: repositorySchema }),
				},
			},
			description: "Repository created.",
		},
		400: {
			content: { "application/json": { schema: errorSchema } },
			description: "Invalid repository or branch name.",
		},
		403: {
			content: { "application/json": { schema: errorSchema } },
			description: "Viewers cannot create repositories.",
		},
		404: notFound,
		409: {
			content: { "application/json": { schema: errorSchema } },
			description: "A repository with this name already exists.",
		},
		503: unavailable,
	},
});

storageRepositories.openapi(createRepositoryRoute, async (c) => {
	const user = c.get("user")!;
	const { orgId } = c.req.valid("param");
	const { name, defaultBranch } = c.req.valid("json");
	assertPloyGitEnabled();
	await assertOrganizationMember(user.id, orgId);

	const repository = await createPloyRepository({
		organizationId: orgId,
		userId: user.id,
		name,
		defaultBranch,
	});
	return c.json({ repository: serializeRepository(repository) }, 201);
});

const getRepositoryRoute = createRoute({
	method: "get",
	path: "/{orgId}/repositories/{repositoryId}",
	request: {
		params: z.object({ orgId: z.string(), repositoryId: z.string() }),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						repository: repositorySchema,
						projects: z.array(
							z.object({
								id: z.string(),
								name: z.string(),
								status: z.enum(["active", "inactive", "deleted"]),
							}),
						),
						sync: z
							.object({
								upstream: z.object({
									owner: z.string(),
									name: z.string(),
									defaultBranch: z.string().optional(),
								}),
								status: z
									.enum(["pending", "syncing", "synced", "failed"])
									.nullable(),
								error: z.string().nullable(),
								syncedAt: z.string().nullable(),
							})
							.nullable(),
					}),
				},
			},
			description: "Repository details.",
		},
		404: notFound,
	},
});

storageRepositories.openapi(getRepositoryRoute, async (c) => {
	const user = c.get("user")!;
	const { orgId, repositoryId } = c.req.valid("param");
	await assertMember(user.id, orgId);
	const repository = await loadPloyRepository(orgId, repositoryId);
	const dto = serializeRepository(repository);

	return c.json(
		{
			repository: dto,
			projects: repository.projects.map((project) => ({
				id: project.id,
				name: project.name,
				status: project.status,
			})),
			sync: repository.storageUpstream
				? {
						upstream: repository.storageUpstream,
						status: dto.storageSyncStatus,
						error: dto.storageSyncError,
						syncedAt: dto.storageSyncedAt,
					}
				: null,
		},
		200,
	);
});

const branchesRoute = createRoute({
	method: "get",
	path: "/{orgId}/repositories/{repositoryId}/branches",
	request: {
		params: z.object({ orgId: z.string(), repositoryId: z.string() }),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						branches: z.array(
							z.object({ name: z.string(), headSha: z.string() }),
						),
					}),
				},
			},
			description: "Branches pushed to the repository.",
		},
		404: notFound,
		503: unavailable,
	},
});

storageRepositories.openapi(branchesRoute, async (c) => {
	const user = c.get("user")!;
	const { orgId, repositoryId } = c.req.valid("param");
	assertPloyGitEnabled();
	await assertMember(user.id, orgId);
	const repository = await loadPloyRepository(orgId, repositoryId);
	const branches = repository.storageRepoId
		? await getPloyGitBackend()
				.listBranches(repository.storageRepoId)
				.catch(() => [])
		: [];
	return c.json({ branches }, 200);
});

const deleteRepositoryRoute = createRoute({
	method: "delete",
	path: "/{orgId}/repositories/{repositoryId}",
	request: {
		params: z.object({ orgId: z.string(), repositoryId: z.string() }),
		body: {
			content: {
				"application/json": {
					schema: z.object({ confirm: z.literal("DELETE") }),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": { schema: z.object({ message: z.string() }) },
			},
			description: "Repository deleted.",
		},
		403: {
			content: { "application/json": { schema: errorSchema } },
			description: "Only owners and admins can delete repositories.",
		},
		404: notFound,
		409: {
			content: { "application/json": { schema: errorSchema } },
			description: "An active project still uses the repository.",
		},
		503: unavailable,
	},
});

storageRepositories.openapi(deleteRepositoryRoute, async (c) => {
	const user = c.get("user")!;
	const { orgId, repositoryId } = c.req.valid("param");
	assertPloyGitEnabled();
	await assertOrganizationManager(user.id, orgId);
	const repository = await loadPloyRepository(orgId, repositoryId);
	if (repository.projects.length > 0) {
		throw new HTTPException(409, {
			message: "Delete or move the projects using this repository first",
		});
	}

	if (repository.storageRepoId) {
		await getPloyGitBackend().deleteRepo(repository.storageRepoId);
	}
	await db
		.delete(tables.repository)
		.where(eq(tables.repository.id, repository.id));
	logger.info("Deleted Ploy Git repository", {
		repositoryId: repository.id,
		organizationId: orgId,
		userId: user.id,
	});
	return c.json({ message: "Repository deleted" }, 200);
});

import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { Octokit } from "@octokit/rest";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { assertOrganizationManager } from "@/middleware/organization-role.js";
import { upsertRepositoryFromGitHub } from "@/services/project-provision.js";
import {
	assertPloyGitEnabled,
	getOrganizationRole,
} from "@/services/repository-access.js";
import {
	findActiveMigration,
	IN_PROGRESS_DEPLOYMENT_STATUSES,
} from "@/services/source-migration.js";
import { createPloyRepository } from "@/services/storage-repository.js";
import {
	repositorySchema,
	serializeRepository,
} from "@/utils/repository-dto.js";

import {
	db,
	eq,
	getGitHubToken,
	ProjectStatus,
	RepositoryProvider,
	SourceMigrationKind,
	SourceMigrationStatus,
	tables,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";
import { toRepoSlug } from "@meetploy/shared";
import {
	getSourceProvider,
	isGitHubSyncEnabled,
	isPloyGitEnabled,
	splitFullName,
} from "@meetploy/source";

import type { ServerTypes } from "@/vars.js";

export const projectSource = new OpenAPIHono<ServerTypes>();

type SourceMigrationRow = typeof tables.sourceMigration.$inferSelect;

const sourceMigrationSchema = z.object({
	id: z.string(),
	projectId: z.string(),
	kind: z.enum(["github_to_ploy", "ploy_to_github", "enable_github_sync"]),
	status: z.enum(["pending", "running", "success", "failure"]),
	fromRepositoryId: z.string().nullable(),
	toRepositoryId: z.string().nullable(),
	requestedByUserId: z.string().nullable(),
	errorMessage: z.string().nullable(),
	createdAt: z.string(),
	startedAt: z.string().nullable(),
	completedAt: z.string().nullable(),
});

function serializeMigration(migration: SourceMigrationRow) {
	return {
		id: migration.id,
		projectId: migration.projectId,
		kind: migration.kind,
		status: migration.status,
		fromRepositoryId: migration.fromRepositoryId,
		toRepositoryId: migration.toRepositoryId,
		requestedByUserId: migration.requestedByUserId,
		errorMessage: migration.errorMessage,
		createdAt: migration.createdAt.toISOString(),
		startedAt: migration.startedAt?.toISOString() ?? null,
		completedAt: migration.completedAt?.toISOString() ?? null,
	};
}

const errorSchema = z.object({ message: z.string() });
const errorResponses = {
	400: {
		content: { "application/json": { schema: errorSchema } },
		description: "Invalid request.",
	},
	401: {
		content: { "application/json": { schema: errorSchema } },
		description: "GitHub account not connected.",
	},
	403: {
		content: { "application/json": { schema: errorSchema } },
		description: "Only owners and admins can move a project's source.",
	},
	404: {
		content: { "application/json": { schema: errorSchema } },
		description: "Project not found.",
	},
	409: {
		content: { "application/json": { schema: errorSchema } },
		description: "A move or deployment is already in progress.",
	},
	503: {
		content: { "application/json": { schema: errorSchema } },
		description: "Ploy Git or GitHub sync is not enabled.",
	},
};

const migrationAccepted = {
	202: {
		content: {
			"application/json": {
				schema: z.object({ migration: sourceMigrationSchema }),
			},
		},
		description: "The move was queued.",
	},
};

const confirmSchema = z.literal("MOVE", {
	message: 'Type "MOVE" to confirm',
});

async function loadProject(projectId: string) {
	const project = await db.query.project.findFirst({
		where: {
			id: { eq: projectId },
			status: { ne: ProjectStatus.DELETED },
		},
		with: { repository: true },
	});
	if (!project) {
		throw new HTTPException(404, { message: "Project not found" });
	}
	return project;
}

async function loadProjectForMember(userId: string, projectId: string) {
	const project = await loadProject(projectId);
	const role = await getOrganizationRole(userId, project.organizationId);
	if (!role) {
		throw new HTTPException(404, { message: "Project not found" });
	}
	return { project, role };
}

/** Owners/admins only, and nothing else may be moving or deploying. */
async function loadProjectForMove(userId: string, projectId: string) {
	const project = await loadProject(projectId);
	await assertOrganizationManager(userId, project.organizationId);
	if (!project.repository) {
		throw new HTTPException(400, {
			message: "Project has no connected repository",
		});
	}
	if (await findActiveMigration(project.id)) {
		throw new HTTPException(409, {
			message: "A source move is already in progress for this project",
		});
	}
	const deploying = await db.query.deployment.findFirst({
		where: {
			projectId: { eq: project.id },
			status: { in: IN_PROGRESS_DEPLOYMENT_STATUSES },
		},
	});
	if (deploying) {
		throw new HTTPException(409, {
			message: "Wait for the running deployment to finish before moving",
		});
	}
	return { project, repository: project.repository };
}

async function createMigration(
	values: typeof tables.sourceMigration.$inferInsert,
) {
	const [migration] = await db
		.insert(tables.sourceMigration)
		.values(values)
		.returning();
	logger.info("Queued source move", {
		migrationId: migration.id,
		projectId: migration.projectId,
		kind: migration.kind,
	});
	return migration;
}

const getSourceRoute = createRoute({
	method: "get",
	path: "/{id}/source",
	request: { params: z.object({ id: z.string() }) },
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						repository: repositorySchema.nullable(),
						hasCommits: z.boolean(),
						codeStorageEnabled: z.boolean(),
						githubSyncEnabled: z.boolean(),
						canMoveToPloy: z.boolean(),
						canMoveToGithub: z.boolean(),
						canEnableGithubSync: z.boolean(),
						activeMigration: sourceMigrationSchema.nullable(),
						lastMigration: sourceMigrationSchema.nullable(),
					}),
				},
			},
			description: "Where the project's code lives and which moves apply.",
		},
		404: errorResponses[404],
	},
});

projectSource.openapi(getSourceRoute, async (c) => {
	const user = c.get("user")!;
	const { id } = c.req.valid("param");
	const { project } = await loadProjectForMember(user.id, id);
	const repository = project.repository;

	const [activeMigration, lastMigration] = await Promise.all([
		findActiveMigration(project.id),
		db.query.sourceMigration.findFirst({
			where: { projectId: { eq: project.id } },
			orderBy: (migration, { desc }) => [desc(migration.createdAt)],
		}),
	]);

	let hasCommits = false;
	if (repository) {
		hasCommits = await getSourceProvider(repository, { userId: user.id })
			.getHeadCommit(repository.defaultBranch)
			.then((head) => head !== null)
			.catch(() => repository.provider === RepositoryProvider.GITHUB);
	}

	const codeStorageEnabled = isPloyGitEnabled();
	const githubSyncEnabled = isGitHubSyncEnabled();
	const isGitHub = repository?.provider === RepositoryProvider.GITHUB;
	const isPloy = repository?.provider === RepositoryProvider.PLOY;

	return c.json(
		{
			repository: repository ? serializeRepository(repository) : null,
			hasCommits,
			codeStorageEnabled,
			githubSyncEnabled,
			canMoveToPloy: codeStorageEnabled && isGitHub,
			canMoveToGithub: isPloy && !repository.storageUpstream,
			canEnableGithubSync: githubSyncEnabled && isGitHub,
			activeMigration: activeMigration
				? serializeMigration(activeMigration)
				: null,
			lastMigration: lastMigration ? serializeMigration(lastMigration) : null,
		},
		200,
	);
});

const listMigrationsRoute = createRoute({
	method: "get",
	path: "/{id}/source/migrations",
	request: { params: z.object({ id: z.string() }) },
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ migrations: z.array(sourceMigrationSchema) }),
				},
			},
			description: "Source moves for the project, newest first.",
		},
		404: errorResponses[404],
	},
});

projectSource.openapi(listMigrationsRoute, async (c) => {
	const user = c.get("user")!;
	const { id } = c.req.valid("param");
	const { project } = await loadProjectForMember(user.id, id);
	const migrations = await db.query.sourceMigration.findMany({
		where: { projectId: { eq: project.id } },
		orderBy: (migration, { desc }) => [desc(migration.createdAt)],
		limit: 20,
	});
	return c.json({ migrations: migrations.map(serializeMigration) }, 200);
});

const moveToPloyRoute = createRoute({
	method: "post",
	path: "/{id}/source/move-to-ploy",
	request: {
		params: z.object({ id: z.string() }),
		body: {
			content: {
				"application/json": {
					schema: z.object({
						confirm: confirmSchema,
						name: z.string().min(1).max(100).optional(),
					}),
				},
			},
		},
	},
	responses: { ...migrationAccepted, ...errorResponses },
});

projectSource.openapi(moveToPloyRoute, async (c) => {
	const user = c.get("user")!;
	const { id } = c.req.valid("param");
	const { name } = c.req.valid("json");
	assertPloyGitEnabled();
	const { project, repository } = await loadProjectForMove(user.id, id);
	if (repository.provider !== RepositoryProvider.GITHUB) {
		throw new HTTPException(400, {
			message: "This project already uses Ploy Git",
		});
	}

	const target = await createPloyRepository({
		organizationId: project.organizationId,
		userId: user.id,
		name: name ?? toRepoSlug(repository.name),
		defaultBranch: repository.defaultBranch,
		syncEnabled: false,
	});
	const migration = await createMigration({
		projectId: project.id,
		organizationId: project.organizationId,
		requestedByUserId: user.id,
		kind: SourceMigrationKind.GITHUB_TO_PLOY,
		status: SourceMigrationStatus.PENDING,
		fromRepositoryId: repository.id,
		toRepositoryId: target.id,
	});
	return c.json({ migration: serializeMigration(migration) }, 202);
});

const moveToGithubRoute = createRoute({
	method: "post",
	path: "/{id}/source/move-to-github",
	request: {
		params: z.object({ id: z.string() }),
		body: {
			content: {
				"application/json": {
					schema: z.object({
						confirm: confirmSchema,
						target: z.union([
							z.object({
								owner: z.string().min(1),
								repo: z.string().min(1),
							}),
							z.object({
								createNew: z.object({
									name: z.string().min(1).max(100),
									private: z.boolean().default(true),
								}),
							}),
						]),
					}),
				},
			},
		},
	},
	responses: { ...migrationAccepted, ...errorResponses },
});

projectSource.openapi(moveToGithubRoute, async (c) => {
	const user = c.get("user")!;
	const { id } = c.req.valid("param");
	const { target } = c.req.valid("json");
	const { project, repository } = await loadProjectForMove(user.id, id);
	if (repository.provider !== RepositoryProvider.PLOY) {
		throw new HTTPException(400, {
			message: "This project already uses GitHub",
		});
	}

	const token = await getGitHubToken(user.id);
	if (!token) {
		throw new HTTPException(401, { message: "GitHub account not connected" });
	}
	const octokit = new Octokit({ auth: token });

	let githubRepo;
	if ("createNew" in target) {
		({ data: githubRepo } = await octokit.rest.repos.createForAuthenticatedUser(
			{
				name: target.createNew.name,
				private: target.createNew.private,
				auto_init: false,
			},
		));
	} else {
		({ data: githubRepo } = await octokit.rest.repos.get({
			owner: target.owner,
			repo: target.repo,
		}));
		const isEmpty = await octokit.rest.repos
			.listCommits({ owner: target.owner, repo: target.repo, per_page: 1 })
			.then(({ data }) => data.length === 0)
			.catch((error: unknown) => {
				const status =
					error && typeof error === "object" && "status" in error
						? error.status
						: undefined;
				return status === 409;
			});
		if (!isEmpty) {
			throw new HTTPException(409, {
				message:
					"The target GitHub repository must be empty so no history is overwritten",
			});
		}
	}

	const upserted = await upsertRepositoryFromGitHub(user.id, githubRepo);
	const [targetRepository] = await db
		.update(tables.repository)
		.set({ defaultBranch: repository.defaultBranch })
		.where(eq(tables.repository.id, upserted.id))
		.returning();

	const migration = await createMigration({
		projectId: project.id,
		organizationId: project.organizationId,
		requestedByUserId: user.id,
		kind: SourceMigrationKind.PLOY_TO_GITHUB,
		status: SourceMigrationStatus.PENDING,
		fromRepositoryId: repository.id,
		toRepositoryId: targetRepository.id,
	});
	return c.json({ migration: serializeMigration(migration) }, 202);
});

const enableGithubSyncRoute = createRoute({
	method: "post",
	path: "/{id}/source/enable-github-sync",
	request: {
		params: z.object({ id: z.string() }),
		body: {
			content: {
				"application/json": {
					schema: z.object({
						confirm: confirmSchema,
						name: z.string().min(1).max(100).optional(),
					}),
				},
			},
		},
	},
	responses: { ...migrationAccepted, ...errorResponses },
});

projectSource.openapi(enableGithubSyncRoute, async (c) => {
	const user = c.get("user")!;
	const { id } = c.req.valid("param");
	const { name } = c.req.valid("json");
	if (!isGitHubSyncEnabled()) {
		throw new HTTPException(503, {
			message: "GitHub sync is not enabled on this installation",
		});
	}
	const { project, repository } = await loadProjectForMove(user.id, id);
	if (repository.provider !== RepositoryProvider.GITHUB) {
		throw new HTTPException(400, {
			message: "Only GitHub-backed projects can enable GitHub sync",
		});
	}

	const { owner, repo } = splitFullName(repository.fullName);
	const target = await createPloyRepository({
		organizationId: project.organizationId,
		userId: user.id,
		name: name ?? toRepoSlug(repository.name),
		upstream: { owner, name: repo, defaultBranch: repository.defaultBranch },
	});
	const migration = await createMigration({
		projectId: project.id,
		organizationId: project.organizationId,
		requestedByUserId: user.id,
		kind: SourceMigrationKind.ENABLE_GITHUB_SYNC,
		status: SourceMigrationStatus.RUNNING,
		startedAt: new Date(),
		fromRepositoryId: repository.id,
		toRepositoryId: target.id,
	});
	return c.json({ migration: serializeMigration(migration) }, 202);
});

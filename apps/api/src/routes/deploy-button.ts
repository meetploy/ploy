import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { Octokit } from "@octokit/rest";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import {
	buildGitHubAppInstallUrl,
	isDeployButtonAttemptExpired,
	isDeploymentLeaseExpired,
	isDefinitiveGitHubResponseError,
	isGitHubAppAccessResponseError,
	normalizeEnvironmentKeys,
	parseEnvironmentKeys,
	parseGitHubRepositoryUrl,
	validateEnvironmentLink,
	validateGitHubRepositoryName,
} from "@/services/deploy-button.js";
import {
	assertOrganizationAccess,
	assertProjectLimit,
	createProjectWithInitialDeployment,
	upsertRepositoryFromGitHub,
} from "@/services/project-provision.js";
import { scanRepositoryForPloyProjects } from "@/services/repo-scan.js";

import {
	and,
	db,
	eq,
	getGitHubAppInstallationToken,
	getGitHubAppInstallationTokenForInstallation,
	getGitHubToken,
	ProjectKind,
	ProjectStatus,
	ProjectVisibility,
	tables,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";

import type { GitHubRepoPayload } from "@/services/project-provision.js";
import type { ScannedRepository } from "@/services/repo-scan.js";
import type { ServerTypes } from "@/vars.js";

const ATTEMPT_LIFETIME_MS = 24 * 60 * 60 * 1000;
const REPOSITORY_CREATION_GRACE_MS = 60 * 1000;

class GitHubAppAccessError extends Error {}

const sourceQuerySchema = z.object({
	"repository-url": z.string().min(1).max(2048),
	"project-name": z.string().trim().min(1).max(255).optional(),
	"repository-name": z.string().trim().min(1).max(100).optional(),
	"ploy-config": z.string().trim().min(1).max(500).optional(),
	env: z.string().max(2048).optional(),
	envDescription: z.string().max(500).optional(),
	envLink: z.string().max(2048).optional(),
});

const projectCandidateSchema = z.object({
	configPath: z.string(),
	name: z.string(),
	kind: z.enum(["nextjs", "static", "dynamic", "worker"]).nullable(),
});

const previewSchema = z.object({
	source: z.object({
		owner: z.string(),
		repository: z.string(),
		fullName: z.string(),
		description: z.string().nullable(),
		url: z.string(),
		defaultBranch: z.string(),
		ownerAvatarUrl: z.string(),
	}),
	githubUser: z.object({
		login: z.string(),
		avatarUrl: z.string(),
	}),
	projects: z.array(projectCandidateSchema),
	invalidProjects: z.array(z.object({ path: z.string(), reason: z.string() })),
	defaults: z.object({
		projectName: z.string(),
		repositoryName: z.string(),
		ployConfigPath: z.string().nullable(),
		environmentKeys: z.array(z.string()),
		environmentDescription: z.string().nullable(),
		environmentLink: z.string().nullable(),
	}),
});

const createAttemptSchema = z.object({
	repositoryUrl: z.string().min(1).max(2048),
	organizationId: z.string().min(1),
	repositoryName: z.string().trim().min(1).max(100),
	projectName: z.string().trim().min(1).max(255),
	ployConfigPath: z.string().trim().min(1).max(500),
	visibility: z.enum(["public", "private"]),
	environmentKeys: z.array(z.string()).max(20),
	environmentDescription: z.string().max(500).nullable().optional(),
	environmentLink: z.string().max(2048).nullable().optional(),
});

const attemptSchema = z.object({
	id: z.string(),
	status: z.enum([
		"creating_repository",
		"awaiting_installation",
		"ready",
		"deploying",
		"completed",
		"failed",
	]),
	expiresAt: z.string(),
	sourceRepository: z.string(),
	targetRepository: z.string(),
	targetRepositoryUrl: z.string().nullable(),
	projectName: z.string(),
	ployConfigPath: z.string(),
	organizationId: z.string(),
	environmentKeys: z.array(z.string()),
	environmentDescription: z.string().nullable(),
	environmentLink: z.string().nullable(),
	installUrl: z.string().nullable(),
	projectId: z.string().nullable(),
	deploymentId: z.string().nullable(),
});

const finalizeAttemptSchema = z.object({
	variables: z
		.array(
			z.object({
				key: z.string().min(1).max(255),
				value: z.string().min(1).max(65536),
			}),
		)
		.max(20),
});

interface LoadedTemplate {
	owner: string;
	repository: string;
	githubRepository: Awaited<
		ReturnType<Octokit["rest"]["repos"]["get"]>
	>["data"];
	scan: ScannedRepository;
}

function validationError<T>(operation: () => T): T {
	try {
		return operation();
	} catch (error) {
		throw new HTTPException(400, {
			message: error instanceof Error ? error.message : "Invalid deploy button",
		});
	}
}

function getRequestStatus(error: unknown): number | null {
	if (
		typeof error === "object" &&
		error !== null &&
		"status" in error &&
		typeof error.status === "number"
	) {
		return error.status;
	}
	return null;
}

async function loadTemplate(
	octokit: Octokit,
	repositoryUrl: string,
): Promise<LoadedTemplate> {
	const { owner, repository } = validationError(() =>
		parseGitHubRepositoryUrl(repositoryUrl),
	);

	let githubRepository: LoadedTemplate["githubRepository"];
	try {
		const response = await octokit.rest.repos.get({ owner, repo: repository });
		githubRepository = response.data;
	} catch (error) {
		if (getRequestStatus(error) === 404) {
			throw new HTTPException(404, {
				message: "GitHub template repository not found",
			});
		}
		throw error;
	}

	if (githubRepository.private) {
		throw new HTTPException(400, {
			message: "Deploy buttons currently support public templates only",
		});
	}
	if (!githubRepository.is_template) {
		throw new HTTPException(400, {
			message: "The source repository must be marked as a GitHub template",
		});
	}

	const scan = await scanRepositoryForPloyProjects(
		octokit,
		owner,
		repository,
		githubRepository.default_branch,
	);
	if (scan.projects.length === 0) {
		throw new HTTPException(400, {
			message: "The template must contain a valid ploy.yaml",
		});
	}

	return { owner, repository, githubRepository, scan };
}

async function getAuthenticatedOctokit(userId: string): Promise<Octokit> {
	const token = await getGitHubToken(userId);
	if (!token) {
		throw new HTTPException(401, {
			message: "Connect your GitHub account to deploy this template",
		});
	}
	return new Octokit({ auth: token });
}

function resolveSelectedProject(
	scan: ScannedRepository,
	configPath?: string | null,
) {
	const selected = configPath
		? scan.projects.find((project) => project.configPath === configPath)
		: scan.projects.length === 1
			? scan.projects[0]
			: null;

	if (!selected) {
		throw new HTTPException(400, {
			message: configPath
				? "Selected ploy.yaml was not found in the template"
				: "Choose which ploy.yaml to deploy",
		});
	}
	return selected;
}

function mapProjectKind(kind?: "nextjs" | "static" | "dynamic" | "worker") {
	return kind === "static" ? ProjectKind.STATIC : ProjectKind.DYNAMIC;
}

function buildTargetRepositoryPayload(
	repository: Awaited<ReturnType<Octokit["request"]>>["data"] & {
		id: number;
		name: string;
		full_name: string;
		private: boolean;
		html_url: string;
	},
): GitHubRepoPayload {
	return {
		id: repository.id,
		name: repository.name,
		full_name: repository.full_name,
		description:
			"description" in repository && typeof repository.description === "string"
				? repository.description
				: null,
		private: repository.private,
		default_branch:
			"default_branch" in repository &&
			typeof repository.default_branch === "string"
				? repository.default_branch
				: "main",
		language: null,
		stargazers_count: 0,
		forks_count: 0,
		open_issues_count: 0,
		html_url: repository.html_url,
		clone_url:
			"clone_url" in repository && typeof repository.clone_url === "string"
				? repository.clone_url
				: `${repository.html_url}.git`,
		ssh_url:
			"ssh_url" in repository && typeof repository.ssh_url === "string"
				? repository.ssh_url
				: `git@github.com:${repository.full_name}.git`,
		pushed_at:
			"pushed_at" in repository && typeof repository.pushed_at === "string"
				? repository.pushed_at
				: null,
	};
}

async function getAttempt(userId: string, attemptId: string) {
	const attempt = await db.query.deployButtonAttempt.findFirst({
		where: {
			id: { eq: attemptId },
			userId: { eq: userId },
		},
	});
	if (!attempt) {
		throw new HTTPException(404, { message: "Deploy attempt not found" });
	}
	if (isDeployButtonAttemptExpired(attempt)) {
		throw new HTTPException(410, { message: "Deploy attempt has expired" });
	}
	return attempt;
}

type DeployButtonAttempt = Awaited<ReturnType<typeof getAttempt>>;

async function persistTargetRepository(
	attempt: DeployButtonAttempt,
	repository: Parameters<typeof buildTargetRepositoryPayload>[0],
) {
	const targetRepository = await upsertRepositoryFromGitHub(
		attempt.userId,
		buildTargetRepositoryPayload(repository),
	);
	const [updated] = await db
		.update(tables.deployButtonAttempt)
		.set({
			repositoryId: targetRepository.id,
			status: "awaiting_installation",
		})
		.where(eq(tables.deployButtonAttempt.id, attempt.id))
		.returning();
	return updated;
}

async function reconcileCreatingRepository(attempt: DeployButtonAttempt) {
	if (attempt.repositoryId) {
		const [updated] = await db
			.update(tables.deployButtonAttempt)
			.set({ status: "awaiting_installation" })
			.where(eq(tables.deployButtonAttempt.id, attempt.id))
			.returning();
		return updated;
	}

	const octokit = await getAuthenticatedOctokit(attempt.userId);
	try {
		const response = await octokit.rest.repos.get({
			owner: attempt.targetOwner,
			repo: attempt.targetRepository,
		});
		return await persistTargetRepository(attempt, response.data);
	} catch (error) {
		if (getRequestStatus(error) !== 404) {
			throw error;
		}
	}

	if (Date.now() - attempt.createdAt.getTime() < REPOSITORY_CREATION_GRACE_MS) {
		return attempt;
	}

	const [failed] = await db
		.update(tables.deployButtonAttempt)
		.set({ status: "failed" })
		.where(eq(tables.deployButtonAttempt.id, attempt.id))
		.returning();
	return failed;
}

async function reconcileGitHubInstallation(
	attempt: DeployButtonAttempt,
	repository: NonNullable<
		Awaited<ReturnType<typeof db.query.repository.findFirst>>
	>,
) {
	const installations = await db.query.githubInstallation.findMany({
		where: {
			userId: { eq: attempt.userId },
			githubAccountId: { eq: String(attempt.targetAccountId) },
			deleted: false,
		},
	});
	const linkedInstallation = repository.githubInstallationId
		? installations.find(
				(installation) => installation.id === repository.githubInstallationId,
			)
		: null;
	const orderedInstallations = linkedInstallation
		? [
				linkedInstallation,
				...installations.filter(
					(installation) => installation.id !== linkedInstallation.id,
				),
			]
		: installations;
	for (const installation of orderedInstallations) {
		if (installation.suspendedAt) {
			continue;
		}

		try {
			const token = await getGitHubAppInstallationTokenForInstallation(
				installation.githubInstallationId,
			);
			if (!token) {
				continue;
			}
			const octokit = new Octokit({ auth: token });
			await octokit.rest.repos.get({
				owner: attempt.targetOwner,
				repo: attempt.targetRepository,
			});
			await db
				.update(tables.repository)
				.set({ githubInstallationId: installation.id })
				.where(eq(tables.repository.id, repository.id));
			return true;
		} catch (error) {
			if (![401, 403, 404].includes(getRequestStatus(error) ?? 0)) {
				throw error;
			}
		}
	}

	return false;
}

async function scanTargetRepository(
	attempt: DeployButtonAttempt,
	repository: NonNullable<
		Awaited<ReturnType<typeof db.query.repository.findFirst>>
	>,
) {
	if (!repository.githubInstallationId) {
		throw new GitHubAppAccessError();
	}

	let appToken: string | null;
	try {
		appToken = await getGitHubAppInstallationToken(repository.id);
	} catch (error) {
		if (isGitHubAppAccessResponseError(getRequestStatus(error))) {
			throw new GitHubAppAccessError();
		}
		throw error;
	}
	if (!appToken) {
		throw new GitHubAppAccessError();
	}

	const octokit = new Octokit({ auth: appToken });
	const [owner, repo] = repository.fullName.split("/");
	try {
		return await scanRepositoryForPloyProjects(
			octokit,
			owner,
			repo,
			repository.defaultBranch,
		);
	} catch (error) {
		if (isGitHubAppAccessResponseError(getRequestStatus(error))) {
			throw new GitHubAppAccessError();
		}
		throw error;
	}
}

async function reconcileDeployingAttempt(attempt: DeployButtonAttempt) {
	if (!isDeploymentLeaseExpired(attempt.updatedAt)) {
		return attempt;
	}

	const projects = await db.query.project.findMany({
		where: {
			organizationId: { eq: attempt.organizationId },
			repositoryId: { eq: attempt.repositoryId ?? "" },
			status: { ne: ProjectStatus.DELETED },
			createdAt: { gte: attempt.createdAt },
		},
		orderBy: { createdAt: "desc" },
	});
	const expectedConfigPath =
		attempt.ployConfigPath === "ploy.yaml" ? null : attempt.ployConfigPath;
	const project = projects.find(
		(candidate) =>
			candidate.ployConfigPath === expectedConfigPath &&
			candidate.description ===
				`Deployed from ${attempt.sourceOwner}/${attempt.sourceRepository}`,
	);

	const [updated] = await db
		.update(tables.deployButtonAttempt)
		.set(
			project
				? {
						projectId: project.id,
						deploymentId: project.latestDeploymentId,
						status: "completed",
					}
				: { status: "ready" },
		)
		.where(eq(tables.deployButtonAttempt.id, attempt.id))
		.returning();
	return updated;
}

async function refreshAttemptStatus(
	attempt: DeployButtonAttempt,
): Promise<DeployButtonAttempt> {
	if (attempt.status === "creating_repository") {
		const reconciled = await reconcileCreatingRepository(attempt);
		return reconciled.status === "awaiting_installation"
			? await refreshAttemptStatus(reconciled)
			: reconciled;
	}
	if (attempt.status === "deploying") {
		return await reconcileDeployingAttempt(attempt);
	}
	if (
		!["awaiting_installation", "ready"].includes(attempt.status) ||
		!attempt.repositoryId
	) {
		return attempt;
	}

	const repository = await db.query.repository.findFirst({
		where: {
			id: { eq: attempt.repositoryId },
			userId: { eq: attempt.userId },
		},
	});
	if (!repository) {
		return attempt;
	}
	const hasAccess = await reconcileGitHubInstallation(attempt, repository);
	if (hasAccess === (attempt.status === "ready")) {
		return attempt;
	}

	const [updated] = await db
		.update(tables.deployButtonAttempt)
		.set({ status: hasAccess ? "ready" : "awaiting_installation" })
		.where(eq(tables.deployButtonAttempt.id, attempt.id))
		.returning();
	return updated;
}

async function serializeAttempt(
	attempt: Awaited<ReturnType<typeof getAttempt>>,
) {
	const repository = attempt.repositoryId
		? await db.query.repository.findFirst({
				where: {
					id: { eq: attempt.repositoryId },
					userId: { eq: attempt.userId },
				},
			})
		: null;
	const project = attempt.projectId
		? await db.query.project.findFirst({
				where: {
					id: { eq: attempt.projectId },
					status: { ne: ProjectStatus.DELETED },
				},
			})
		: null;

	return {
		id: attempt.id,
		status: attempt.status,
		expiresAt: attempt.expiresAt.toISOString(),
		sourceRepository: `${attempt.sourceOwner}/${attempt.sourceRepository}`,
		targetRepository: `${attempt.targetOwner}/${attempt.targetRepository}`,
		targetRepositoryUrl: repository?.url ?? null,
		projectName: attempt.projectName,
		ployConfigPath: attempt.ployConfigPath,
		organizationId: attempt.organizationId,
		environmentKeys: attempt.environmentKeys,
		environmentDescription: attempt.environmentDescription,
		environmentLink: attempt.environmentLink,
		installUrl: repository
			? buildGitHubAppInstallUrl({
					appName: process.env.GITHUB_APP_NAME ?? "ploy-test",
					attemptId: attempt.id,
					targetAccountId: attempt.targetAccountId,
					repositoryId: repository.githubId,
				})
			: null,
		projectId: project?.id ?? null,
		deploymentId: attempt.deploymentId ?? project?.latestDeploymentId ?? null,
	};
}

export const deployButton = new OpenAPIHono<ServerTypes>();

const previewRoute = createRoute({
	method: "get",
	path: "/preview",
	request: { query: sourceQuerySchema },
	responses: {
		200: {
			content: { "application/json": { schema: previewSchema } },
			description: "Validated deploy button template.",
		},
	},
});

deployButton.openapi(previewRoute, async (c) => {
	const user = c.get("user")!;
	const query = c.req.valid("query");
	const octokit = await getAuthenticatedOctokit(user.id);
	const [template, authenticatedUser] = await Promise.all([
		loadTemplate(octokit, query["repository-url"]),
		octokit.rest.users.getAuthenticated(),
	]);

	const environmentKeys = validationError(() =>
		parseEnvironmentKeys(query.env),
	);
	const environmentLink = validationError(() =>
		validateEnvironmentLink(query.envLink),
	);
	const requestedConfigPath = query["ploy-config"];
	if (
		requestedConfigPath &&
		!template.scan.projects.some(
			(project) => project.configPath === requestedConfigPath,
		)
	) {
		throw new HTTPException(400, {
			message: "Requested ploy.yaml was not found in the template",
		});
	}

	const defaultProject = requestedConfigPath
		? template.scan.projects.find(
				(project) => project.configPath === requestedConfigPath,
			)
		: template.scan.projects.length === 1
			? template.scan.projects[0]
			: null;
	const repositoryName = validationError(() =>
		validateGitHubRepositoryName(
			query["repository-name"] ?? template.repository,
		),
	);
	const projectName = (
		query["project-name"] ??
		defaultProject?.name ??
		template.repository
	).trim();

	return c.json({
		source: {
			owner: template.owner,
			repository: template.repository,
			fullName: template.githubRepository.full_name,
			description: template.githubRepository.description,
			url: template.githubRepository.html_url,
			defaultBranch: template.githubRepository.default_branch,
			ownerAvatarUrl: template.githubRepository.owner.avatar_url,
		},
		githubUser: {
			login: authenticatedUser.data.login,
			avatarUrl: authenticatedUser.data.avatar_url,
		},
		projects: template.scan.projects.map((project) => ({
			configPath: project.configPath,
			name: project.name,
			kind: project.config.kind ?? null,
		})),
		invalidProjects: template.scan.invalid,
		defaults: {
			projectName,
			repositoryName,
			ployConfigPath: defaultProject?.configPath ?? null,
			environmentKeys,
			environmentDescription: query.envDescription ?? null,
			environmentLink,
		},
	});
});

const createAttemptRoute = createRoute({
	method: "post",
	path: "/attempts",
	request: {
		body: {
			content: { "application/json": { schema: createAttemptSchema } },
		},
	},
	responses: {
		201: {
			content: { "application/json": { schema: attemptSchema } },
			description: "Template repository created.",
		},
	},
});

deployButton.openapi(createAttemptRoute, async (c) => {
	const user = c.get("user")!;
	const body = c.req.valid("json");
	const organization = await assertOrganizationAccess(
		user.id,
		body.organizationId,
	);
	await assertProjectLimit(body.organizationId, organization.plan);

	const repositoryName = validationError(() =>
		validateGitHubRepositoryName(body.repositoryName),
	);
	const environmentKeys = validationError(() =>
		normalizeEnvironmentKeys(body.environmentKeys),
	);
	const environmentLink = validationError(() =>
		validateEnvironmentLink(body.environmentLink ?? undefined),
	);
	const octokit = await getAuthenticatedOctokit(user.id);
	const [template, authenticatedUser] = await Promise.all([
		loadTemplate(octokit, body.repositoryUrl),
		octokit.rest.users.getAuthenticated(),
	]);
	resolveSelectedProject(template.scan, body.ployConfigPath);
	const matchingAttempts = await db.query.deployButtonAttempt.findMany({
		where: {
			userId: { eq: user.id },
			organizationId: { eq: body.organizationId },
			sourceOwner: { eq: template.owner },
			sourceRepository: { eq: template.repository },
			targetOwner: { eq: authenticatedUser.data.login },
			targetRepository: { eq: repositoryName },
		},
		orderBy: { createdAt: "desc" },
	});
	const activeAttempt = matchingAttempts.find(
		(candidate) =>
			!["completed", "failed"].includes(candidate.status) &&
			!isDeployButtonAttemptExpired(candidate) &&
			candidate.projectName === body.projectName.trim() &&
			candidate.ployConfigPath === body.ployConfigPath &&
			candidate.visibility ===
				(body.visibility === "private"
					? ProjectVisibility.PRIVATE
					: ProjectVisibility.PUBLIC) &&
			candidate.environmentKeys.length === environmentKeys.length &&
			candidate.environmentKeys.every((key) => environmentKeys.includes(key)),
	);
	if (activeAttempt) {
		const reconciled = await refreshAttemptStatus(activeAttempt);
		if (reconciled.status !== "failed") {
			return c.json(await serializeAttempt(reconciled), 201);
		}
	}

	const [attempt] = await db
		.insert(tables.deployButtonAttempt)
		.values({
			expiresAt: new Date(Date.now() + ATTEMPT_LIFETIME_MS),
			userId: user.id,
			organizationId: body.organizationId,
			sourceOwner: template.owner,
			sourceRepository: template.repository,
			sourceRef: template.githubRepository.default_branch,
			ployConfigPath: body.ployConfigPath,
			targetOwner: authenticatedUser.data.login,
			targetAccountId: authenticatedUser.data.id,
			targetRepository: repositoryName,
			projectName: body.projectName.trim(),
			visibility:
				body.visibility === "private"
					? ProjectVisibility.PRIVATE
					: ProjectVisibility.PUBLIC,
			environmentKeys,
			environmentDescription: body.environmentDescription ?? null,
			environmentLink,
			status: "creating_repository",
		})
		.returning();

	let generatedRepository: Parameters<typeof buildTargetRepositoryPayload>[0];
	try {
		const response = await octokit.request(
			"POST /repos/{template_owner}/{template_repo}/generate",
			{
				template_owner: template.owner,
				template_repo: template.repository,
				owner: authenticatedUser.data.login,
				name: repositoryName,
				description:
					template.githubRepository.description ??
					`Created from ${template.githubRepository.full_name}`,
				private: body.visibility === "private",
				include_all_branches: false,
			},
		);
		generatedRepository = response.data;
	} catch (error) {
		const status = getRequestStatus(error);
		if (status === 422) {
			await db
				.update(tables.deployButtonAttempt)
				.set({ status: "failed" })
				.where(eq(tables.deployButtonAttempt.id, attempt.id));
			throw new HTTPException(409, {
				message: `GitHub repository ${authenticatedUser.data.login}/${repositoryName} already exists`,
			});
		}
		if (isDefinitiveGitHubResponseError(status)) {
			await db
				.update(tables.deployButtonAttempt)
				.set({ status: "failed" })
				.where(eq(tables.deployButtonAttempt.id, attempt.id));
			if (status === 401) {
				throw new HTTPException(401, {
					message: "Reconnect GitHub and try creating the repository again",
				});
			}
			if (status === 403) {
				throw new HTTPException(403, {
					message:
						"GitHub did not allow this repository to be created. Check your GitHub permissions and try again.",
				});
			}
			throw new HTTPException(400, {
				message: "GitHub rejected the repository creation request",
			});
		}
		logger.warn("GitHub template generation result is unknown", {
			attemptId: attempt.id,
			status,
		});
		return c.json(await serializeAttempt(attempt), 201);
	}

	try {
		const updatedAttempt = await persistTargetRepository(
			attempt,
			generatedRepository,
		);
		return c.json(
			await serializeAttempt(await refreshAttemptStatus(updatedAttempt)),
			201,
		);
	} catch (error) {
		logger.error("Generated GitHub repository could not be persisted", {
			attemptId: attempt.id,
			error: error instanceof Error ? error.message : String(error),
		});
		return c.json(await serializeAttempt(attempt), 201);
	}
});

const getAttemptRoute = createRoute({
	method: "get",
	path: "/attempts/{attemptId}",
	request: { params: z.object({ attemptId: z.string().min(1) }) },
	responses: {
		200: {
			content: { "application/json": { schema: attemptSchema } },
			description: "Current deploy attempt.",
		},
	},
});

deployButton.openapi(getAttemptRoute, async (c) => {
	const user = c.get("user")!;
	const { attemptId } = c.req.valid("param");
	const attempt = await refreshAttemptStatus(
		await getAttempt(user.id, attemptId),
	);
	return c.json(await serializeAttempt(attempt));
});

const finalizeAttemptRoute = createRoute({
	method: "post",
	path: "/attempts/{attemptId}/deploy",
	request: {
		params: z.object({ attemptId: z.string().min(1) }),
		body: {
			content: { "application/json": { schema: finalizeAttemptSchema } },
		},
	},
	responses: {
		201: {
			content: { "application/json": { schema: attemptSchema } },
			description: "Project and initial deployment created.",
		},
	},
});

deployButton.openapi(finalizeAttemptRoute, async (c) => {
	const user = c.get("user")!;
	const { attemptId } = c.req.valid("param");
	const body = c.req.valid("json");
	let attempt = await refreshAttemptStatus(
		await getAttempt(user.id, attemptId),
	);

	if (attempt.status === "completed") {
		return c.json(await serializeAttempt(attempt), 201);
	}
	if (attempt.projectId) {
		const [completed] = await db
			.update(tables.deployButtonAttempt)
			.set({ status: "completed" })
			.where(eq(tables.deployButtonAttempt.id, attempt.id))
			.returning();
		return c.json(await serializeAttempt(completed), 201);
	}
	if (attempt.status !== "ready" || !attempt.repositoryId) {
		throw new HTTPException(409, {
			message:
				attempt.status === "awaiting_installation"
					? "Give the Ploy GitHub App access to the new repository first"
					: "Deploy attempt is not ready",
		});
	}

	const environmentKeys = validationError(() =>
		normalizeEnvironmentKeys(body.variables.map((variable) => variable.key)),
	);
	if (
		body.variables.length !== attempt.environmentKeys.length ||
		environmentKeys.length !== attempt.environmentKeys.length ||
		attempt.environmentKeys.some((key) => !environmentKeys.includes(key))
	) {
		throw new HTTPException(400, {
			message:
				"Provide exactly the environment variables requested by the button",
		});
	}

	const [claimed] = await db
		.update(tables.deployButtonAttempt)
		.set({ status: "deploying" })
		.where(
			and(
				eq(tables.deployButtonAttempt.id, attempt.id),
				eq(tables.deployButtonAttempt.userId, user.id),
				eq(tables.deployButtonAttempt.status, "ready"),
			),
		)
		.returning();
	if (!claimed) {
		throw new HTTPException(409, {
			message: "This template is already being deployed",
		});
	}
	attempt = claimed;
	const repositoryId = attempt.repositoryId;
	if (!repositoryId) {
		throw new HTTPException(409, {
			message: "Template repository has not been created",
		});
	}

	let projectWasCreated = false;
	try {
		const organization = await assertOrganizationAccess(
			user.id,
			attempt.organizationId,
		);
		await assertProjectLimit(attempt.organizationId, organization.plan);
		const repository = await db.query.repository.findFirst({
			where: {
				id: { eq: repositoryId },
				userId: { eq: user.id },
			},
		});
		if (!repository) {
			throw new HTTPException(409, {
				message: "Template repository is unavailable",
			});
		}
		const scan = await scanTargetRepository(attempt, repository);
		const selectedProject = resolveSelectedProject(
			scan,
			attempt.ployConfigPath,
		);
		const variablesByKey = new Map(
			body.variables.map((variable) => [variable.key, variable.value]),
		);
		const { project, deploymentId } = await createProjectWithInitialDeployment({
			userId: user.id,
			organizationId: attempt.organizationId,
			repositoryId: repository.id,
			repositoryName: repository.name,
			repositoryFullName: repository.fullName,
			repositoryDefaultBranch: repository.defaultBranch,
			name: attempt.projectName,
			description: `Deployed from ${attempt.sourceOwner}/${attempt.sourceRepository}`,
			visibility: attempt.visibility,
			kind: mapProjectKind(selectedProject.config.kind),
			ployConfigPath:
				attempt.ployConfigPath === "ploy.yaml" ? null : attempt.ployConfigPath,
			initialEnvironmentVariables: attempt.environmentKeys.map((key) => ({
				key,
				value: variablesByKey.get(key)!,
			})),
		});
		projectWasCreated = true;
		const [completed] = await db
			.update(tables.deployButtonAttempt)
			.set({
				projectId: project.id,
				deploymentId,
				status: "completed",
			})
			.where(eq(tables.deployButtonAttempt.id, attempt.id))
			.returning();
		return c.json(await serializeAttempt(completed), 201);
	} catch (error) {
		if (!projectWasCreated) {
			await db
				.update(tables.deployButtonAttempt)
				.set({
					status:
						error instanceof GitHubAppAccessError
							? "awaiting_installation"
							: "ready",
				})
				.where(eq(tables.deployButtonAttempt.id, attempt.id));
		}
		if (error instanceof GitHubAppAccessError) {
			throw new HTTPException(409, {
				message: "Give the Ploy GitHub App access to the repository first",
			});
		}
		throw error;
	}
});

export default deployButton;

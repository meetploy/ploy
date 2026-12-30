import { HTTPException } from "hono/http-exception";

import { PROJECT_LIMITS } from "@/constants.js";
import { assertOrganizationActive } from "@/lib/billing.js";
import {
	createPendingDeployment,
	generateProjectDeploymentUrl,
	generateUniqueProjectName,
} from "@/services/deployment.js";
import { reconcileGitHubInstallation } from "@/services/github-installation.js";
import { updateRepositoryUser } from "@/services/repository-access.js";

import {
	db,
	EnvironmentVariableKind,
	OrganizationStatus,
	ProjectStatus,
	tables,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";
import { isDevAiSandboxProject, newConfigVersion } from "@meetploy/shared";
import { getSourceProvider, SourceAuthError } from "@meetploy/source";

import type { ProjectKind, ProjectVisibility } from "@meetploy/db";
import type { Octokit } from "@octokit/rest";

/** Structural subset of the GitHub REST repository payload we persist. */
export interface GitHubRepoPayload {
	id: number;
	name: string;
	full_name: string;
	description?: string | null;
	private: boolean;
	default_branch?: string;
	language?: string | null;
	stargazers_count?: number;
	forks_count?: number;
	open_issues_count?: number;
	html_url: string;
	clone_url?: string;
	ssh_url?: string | null;
	pushed_at?: string | null;
}

type Organization = NonNullable<
	Awaited<ReturnType<typeof db.query.organization.findFirst>>
>;

/**
 * Verifies the user belongs to a live organization and returns it. Throws the
 * same 403 every project-creating route returns so behaviour stays uniform.
 */
export async function assertOrganizationAccess(
	userId: string,
	organizationId: string,
): Promise<Organization> {
	const userOrganization = await db.query.userOrganization.findFirst({
		where: {
			userId: { eq: userId },
			organizationId: { eq: organizationId },
		},
		with: {
			organization: true,
		},
	});

	if (
		!userOrganization?.organization ||
		userOrganization.organization.status === OrganizationStatus.DELETED
	) {
		throw new HTTPException(403, {
			message: "You do not have access to this organization",
		});
	}

	return userOrganization.organization;
}

/** Throws 403 when the organization is already at its plan's project limit. */
export async function assertProjectLimit(
	organizationId: string,
	plan: string | null,
): Promise<void> {
	const existingProjects = await db.query.project.findMany({
		where: {
			organizationId: { eq: organizationId },
			status: { ne: ProjectStatus.DELETED },
		},
	});

	const projectCount = existingProjects.filter(
		(project) => !isDevAiSandboxProject(project),
	).length;
	// An unset or unrecognized plan falls back to the free limit rather than
	// leaving the organization unbounded.
	const effectivePlan =
		plan && plan in PROJECT_LIMITS
			? (plan as keyof typeof PROJECT_LIMITS)
			: "free";
	const projectLimit = PROJECT_LIMITS[effectivePlan];

	if (projectCount >= projectLimit) {
		throw new HTTPException(403, {
			message: `You have reached the limit of ${String(projectLimit)} projects for the ${effectivePlan} plan`,
		});
	}
}

/**
 * Inserts (or refreshes) the repository row backing a project. GitHub ids are
 * unique, so a repo that is already connected is updated in place and keeps its
 * user, see `updateRepositoryUser`.
 */
export async function upsertRepositoryFromGitHub(
	userId: string,
	githubRepo: GitHubRepoPayload,
) {
	const repositoryData = {
		githubId: githubRepo.id,
		name: githubRepo.name,
		fullName: githubRepo.full_name,
		description: githubRepo.description ?? null,
		private: githubRepo.private,
		defaultBranch: githubRepo.default_branch ?? "main",
		language: githubRepo.language ?? null,
		stargazersCount: githubRepo.stargazers_count ?? 0,
		forksCount: githubRepo.forks_count ?? 0,
		openIssuesCount: githubRepo.open_issues_count ?? 0,
		url: githubRepo.html_url,
		cloneUrl: githubRepo.clone_url ?? `${githubRepo.html_url}.git`,
		sshUrl: githubRepo.ssh_url ?? `git@github.com:${githubRepo.full_name}.git`,
		pushedAt: githubRepo.pushed_at ? new Date(githubRepo.pushed_at) : null,
		lastSyncAt: new Date(),
	};

	const [stored] = await db
		.insert(tables.repository)
		.values({ ...repositoryData, userId })
		.onConflictDoUpdate({
			target: tables.repository.githubId,
			set: {
				...repositoryData,
				updatedAt: new Date(),
			},
		})
		.returning();
	const repository = await updateRepositoryUser(stored, userId);

	const installation = await reconcileGitHubInstallation(repository);
	return installation
		? { ...repository, githubInstallationId: installation.id }
		: repository;
}

/**
 * Resolves `owner/repo` through the GitHub API and connects it to Ploy.
 * Used by the Vercel import, which knows the repository by name rather than by
 * the numeric id the connect flow carries.
 */
export async function connectRepositoryByFullName(
	octokit: Octokit,
	userId: string,
	owner: string,
	repo: string,
) {
	const { data: githubRepo } = await octokit.rest.repos.get({ owner, repo });
	return await upsertRepositoryFromGitHub(userId, githubRepo);
}

export interface CreateProjectOptions {
	userId: string;
	organizationId: string;
	repository: typeof tables.repository.$inferSelect;
	name: string;
	description?: string | null;
	visibility?: ProjectVisibility;
	kind?: ProjectKind;
	ployConfigPath?: string | null;
	/** Applied at insert time so the first build already uses them. */
	baseDirectory?: string | null;
	buildCommand?: string | null;
	outputDirectory?: string | null;
	initialEnvironmentVariables?: Array<{ key: string; value: string }>;
}

export interface CreatedProject {
	project: NonNullable<Awaited<ReturnType<typeof db.query.project.findFirst>>>;
	deploymentId: string | null;
}

/**
 * Creates the project row and kicks off the first deployment from the
 * repository's newest commit. A failure to reach GitHub leaves the project in
 * place without a deployment rather than failing the whole request — the user
 * can redeploy from the dashboard.
 */
export async function createProjectWithInitialDeployment(
	options: CreateProjectOptions,
): Promise<CreatedProject> {
	const {
		userId,
		organizationId,
		repository,
		description,
		visibility,
		kind,
		ployConfigPath,
		baseDirectory,
		buildCommand,
		outputDirectory,
		initialEnvironmentVariables = [],
	} = options;

	// Monorepo projects get the app directory appended so the generated URL
	// matches the inferred project name.
	await assertOrganizationActive(organizationId);

	const repositoryId = repository.id;
	const appDirName = ployConfigPath?.split("/").at(-2);
	const deploymentUrl = await generateProjectDeploymentUrl(
		appDirName ? `${repository.name}-${appDirName}` : repository.name,
	);

	const name = await generateUniqueProjectName(options.name, organizationId);

	const project = await db.transaction(async (tx) => {
		const [createdProject] = await tx
			.insert(tables.project)
			.values({
				name,
				organizationId,
				repositoryId,
				description: description ?? null,
				visibility,
				kind,
				deploymentUrl,
				ployConfigPath: ployConfigPath ?? null,
				baseDirectory: baseDirectory ?? null,
				buildCommand: buildCommand ?? null,
				outputDirectory: outputDirectory ?? null,
			})
			.returning();

		if (initialEnvironmentVariables.length > 0) {
			await tx.insert(tables.environmentVariable).values(
				initialEnvironmentVariables.map((variable) => ({
					projectId: createdProject.id,
					key: variable.key,
					value: variable.value,
					kind: EnvironmentVariableKind.SECRET,
					...newConfigVersion(),
				})),
			);
		}

		return createdProject;
	});

	let deploymentId: string | null = null;

	try {
		const headCommit = await getSourceProvider(repository, {
			userId,
		}).getHeadCommit(repository.defaultBranch);

		if (headCommit) {
			deploymentId = await createPendingDeployment(
				project.id,
				headCommit.sha,
				repository.defaultBranch,
				deploymentUrl,
				headCommit.message,
			);

			logger.info("Initial deployment created for project", {
				projectId: project.id,
				repositoryId,
				commitSha: headCommit.sha,
				deploymentId,
			});
		} else {
			logger.info("Repository is empty; waiting for the first push", {
				projectId: project.id,
				repositoryId,
			});
		}
	} catch (deployError) {
		if (deployError instanceof SourceAuthError) {
			logger.warn("No GitHub token found for initial deployment", {
				userId,
				repositoryId,
			});
		} else {
			logger.warn("Failed to trigger initial deployment for project", {
				projectId: project.id,
				repositoryId,
				error: deployError,
			});
		}
	}

	return { project, deploymentId };
}

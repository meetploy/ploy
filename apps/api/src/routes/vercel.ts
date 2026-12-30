import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { Octokit } from "@octokit/rest";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import {
	getVercelEnvValue,
	getVercelProject,
	getVercelUser,
	listVercelProjectDomains,
	listVercelProjectEnv,
	listVercelProjects,
	listVercelTeams,
	VercelApiError,
} from "@/lib/vercel.js";
import { assertOrganizationMember } from "@/middleware/organization-role.js";
import {
	assertOrganizationAccess,
	assertProjectLimit,
	connectRepositoryByFullName,
	createProjectWithInitialDeployment,
} from "@/services/project-provision.js";
import {
	filterCustomDomains,
	findMigrationBlocker,
	mapBuildSettings,
	mapVercelFramework,
	planEnvironmentVariables,
	resolveEnvValues,
} from "@/services/vercel-migration.js";

import {
	db,
	EnvironmentVariableKind,
	getGitHubToken,
	ProjectKind,
	ProjectStatus,
	ProjectVisibility,
	tables,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";
import { newConfigVersion } from "@meetploy/shared";

import type { ServerTypes } from "@/vars.js";

export const vercel = new OpenAPIHono<ServerTypes>();

/**
 * Vercel tokens are never persisted. The dashboard holds one in memory for the
 * length of the migration and sends it with each request, so a token that
 * leaks from Ploy is impossible — there is nothing to leak.
 */
const tokenSchema = z.object({
	token: z.string().min(1, "A Vercel access token is required"),
	teamId: z.string().nullable().optional(),
});

const vercelProjectSchema = z.object({
	id: z.string(),
	name: z.string(),
	framework: z.string().nullable(),
	frameworkLabel: z.string(),
	kind: z.enum(["static", "dynamic"]),
	support: z.enum(["dynamic", "static", "unsupported"]),
	note: z.string().nullable(),
	repository: z
		.object({
			owner: z.string(),
			name: z.string(),
			fullName: z.string(),
			provider: z.string(),
			productionBranch: z.string().nullable(),
		})
		.nullable(),
	rootDirectory: z.string().nullable(),
	buildCommand: z.string().nullable(),
	outputDirectory: z.string().nullable(),
	blocker: z.string().nullable(),
	/** Set when this repository already backs a project in the organization. */
	existingProjectId: z.string().nullable(),
	updatedAt: z.number().nullable(),
});

function toHttpException(error: unknown): HTTPException {
	if (error instanceof VercelApiError) {
		if (error.status === 401 || error.status === 403) {
			return new HTTPException(401, {
				message:
					"Vercel rejected the access token. Create a new token at vercel.com/account/tokens and try again.",
			});
		}
		if (error.status === 404) {
			return new HTTPException(404, { message: "Vercel project not found" });
		}
		return new HTTPException(502, {
			message: `Vercel API error: ${error.message}`,
		});
	}

	return new HTTPException(502, {
		message: "Could not reach the Vercel API. Try again in a moment.",
	});
}

const listVercelProjectsRoute = createRoute({
	method: "post",
	path: "/projects",
	request: {
		body: {
			content: {
				"application/json": {
					schema: tokenSchema.extend({
						organizationId: z.string().min(1),
					}),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						account: z.object({
							username: z.string(),
							email: z.string().nullable(),
						}),
						teams: z.array(
							z.object({
								id: z.string(),
								slug: z.string(),
								name: z.string(),
							}),
						),
						projects: z.array(vercelProjectSchema.openapi({})),
					}),
				},
			},
			description: "Vercel projects available for migration.",
		},
		401: {
			content: {
				"application/json": {
					schema: z.object({ message: z.string() }),
				},
			},
			description: "Invalid Vercel token.",
		},
		403: {
			content: {
				"application/json": {
					schema: z.object({ message: z.string() }),
				},
			},
			description: "No access to the organization.",
		},
	},
});

vercel.openapi(listVercelProjectsRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { token, teamId, organizationId } = c.req.valid("json");

	await assertOrganizationAccess(user.id, organizationId);

	let account;
	let teams;
	let vercelProjects;
	try {
		[account, teams, vercelProjects] = await Promise.all([
			getVercelUser(token),
			listVercelTeams(token),
			listVercelProjects(token, teamId),
		]);
	} catch (error) {
		throw toHttpException(error);
	}

	// Repositories already connected in this organization, so the UI can show
	// what has been migrated instead of creating duplicates.
	const existingProjects = await db.query.project.findMany({
		where: {
			organizationId: { eq: organizationId },
			status: { ne: ProjectStatus.DELETED },
		},
		with: {
			repository: true,
		},
	});

	const projectsByRepoFullName = new Map<string, string>();
	for (const project of existingProjects) {
		if (project.repository) {
			projectsByRepoFullName.set(
				project.repository.fullName.toLowerCase(),
				project.id,
			);
		}
	}

	const projects = vercelProjects.map((project) => {
		const mapping = mapVercelFramework(project.framework);
		const blocker = findMigrationBlocker(project.link);
		const fullName = project.link
			? `${project.link.org}/${project.link.repo}`
			: null;

		return {
			id: project.id,
			name: project.name,
			framework: project.framework,
			frameworkLabel: mapping.label,
			kind: mapping.kind,
			support: mapping.support,
			note: mapping.note,
			repository: project.link
				? {
						owner: project.link.org,
						name: project.link.repo,
						fullName: `${project.link.org}/${project.link.repo}`,
						provider: project.link.type,
						productionBranch: project.link.productionBranch,
					}
				: null,
			rootDirectory: project.rootDirectory,
			buildCommand: project.buildCommand,
			outputDirectory: project.outputDirectory,
			blocker: blocker?.message ?? null,
			existingProjectId: fullName
				? (projectsByRepoFullName.get(fullName.toLowerCase()) ?? null)
				: null,
			updatedAt: project.updatedAt,
		};
	});

	logger.info("Listed Vercel projects for migration", {
		userId: user.id,
		organizationId,
		teamId: teamId ?? null,
		projectCount: projects.length,
	});

	return c.json(
		{
			account: { username: account.username, email: account.email },
			teams,
			projects,
		},
		200,
	);
});

const migrateRoute = createRoute({
	method: "post",
	path: "/migrate",
	request: {
		body: {
			content: {
				"application/json": {
					schema: tokenSchema.extend({
						organizationId: z.string().min(1),
						vercelProjectId: z.string().min(1),
						/** Overrides the name inherited from Vercel. */
						name: z.string().min(1).max(255).optional(),
						importEnvironmentVariables: z.boolean().optional(),
					}),
				},
			},
		},
	},
	responses: {
		201: {
			content: {
				"application/json": {
					schema: z.object({
						project: z.object({
							id: z.string(),
							name: z.string(),
							kind: z.enum(["static", "dynamic"]),
							deploymentUrl: z.string(),
						}),
						deploymentId: z.string().nullable(),
						summary: z.object({
							framework: z.string(),
							support: z.enum(["dynamic", "static", "unsupported"]),
							note: z.string().nullable(),
							repository: z.string(),
							baseDirectory: z.string().nullable(),
							buildCommand: z.string().nullable(),
							outputDirectory: z.string().nullable(),
							environmentVariablesImported: z.number(),
							environmentVariablesSkipped: z.array(
								z.object({ key: z.string(), reason: z.string() }),
							),
							domainsToMove: z.array(z.string()),
						}),
					}),
				},
			},
			description: "Project migrated from Vercel.",
		},
		400: {
			content: {
				"application/json": { schema: z.object({ message: z.string() }) },
			},
			description: "The Vercel project cannot be migrated automatically.",
		},
		401: {
			content: {
				"application/json": { schema: z.object({ message: z.string() }) },
			},
			description: "Unauthorized.",
		},
		403: {
			content: {
				"application/json": { schema: z.object({ message: z.string() }) },
			},
			description: "No access to the organization, or project limit reached.",
		},
		404: {
			content: {
				"application/json": { schema: z.object({ message: z.string() }) },
			},
			description: "Vercel project or GitHub repository not found.",
		},
		409: {
			content: {
				"application/json": { schema: z.object({ message: z.string() }) },
			},
			description: "This repository is already deployed on Ploy.",
		},
	},
});

vercel.openapi(migrateRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const {
		token,
		teamId,
		organizationId,
		vercelProjectId,
		name,
		importEnvironmentVariables = true,
	} = c.req.valid("json");

	const organization = await assertOrganizationAccess(user.id, organizationId);
	await assertOrganizationMember(user.id, organizationId);
	await assertProjectLimit(organizationId, organization.plan);

	let vercelProject;
	try {
		vercelProject = await getVercelProject(token, vercelProjectId, teamId);
	} catch (error) {
		throw toHttpException(error);
	}

	const blocker = findMigrationBlocker(vercelProject.link);
	if (blocker || !vercelProject.link) {
		throw new HTTPException(400, {
			message: blocker?.message ?? "This Vercel project cannot be migrated.",
		});
	}

	const githubToken = await getGitHubToken(user.id);
	if (!githubToken) {
		throw new HTTPException(400, {
			message:
				"Connect your GitHub account to Ploy before migrating — Ploy deploys straight from GitHub.",
		});
	}

	const octokit = new Octokit({ auth: githubToken });

	let repository;
	try {
		repository = await connectRepositoryByFullName(
			octokit,
			user.id,
			vercelProject.link.org,
			vercelProject.link.repo,
		);
	} catch (error) {
		logger.warn("Failed to connect GitHub repository during Vercel migration", {
			userId: user.id,
			repo: `${vercelProject.link.org}/${vercelProject.link.repo}`,
			error,
		});
		throw new HTTPException(404, {
			message: `Could not access ${vercelProject.link.org}/${vercelProject.link.repo} on GitHub. Make sure the Ploy GitHub App has access to it.`,
		});
	}

	const mapping = mapVercelFramework(vercelProject.framework);
	const buildSettings = mapBuildSettings(vercelProject);

	// A double-click (or a retried request) must not create a second copy of the
	// same Vercel project. Same repository + same root directory in the same
	// organization is the same app.
	const alreadyMigrated = await db.query.project.findFirst({
		where: {
			organizationId: { eq: organizationId },
			repositoryId: { eq: repository.id },
			status: { ne: ProjectStatus.DELETED },
		},
	});

	if (
		alreadyMigrated &&
		(alreadyMigrated.baseDirectory ?? null) === buildSettings.baseDirectory
	) {
		throw new HTTPException(409, {
			message: `${repository.fullName} is already deployed on Ploy as "${alreadyMigrated.name}".`,
		});
	}

	const { project, deploymentId } = await createProjectWithInitialDeployment({
		userId: user.id,
		organizationId,
		repository,
		name: name ?? vercelProject.name,
		description: `Migrated from Vercel (${vercelProject.name})`,
		visibility: repository.private
			? ProjectVisibility.PRIVATE
			: ProjectVisibility.PUBLIC,
		kind: mapping.kind === "dynamic" ? ProjectKind.DYNAMIC : ProjectKind.STATIC,
		baseDirectory: buildSettings.baseDirectory,
		buildCommand: buildSettings.buildCommand,
		outputDirectory: buildSettings.outputDirectory,
	});

	let environmentVariablesImported = 0;
	let environmentVariablesSkipped: { key: string; reason: string }[] = [];

	if (importEnvironmentVariables) {
		try {
			const envs = await listVercelProjectEnv(token, vercelProject.id, teamId);
			const plan = planEnvironmentVariables(
				envs,
				vercelProject.link.productionBranch ?? repository.defaultBranch,
			);

			// Vercel's list endpoint returns ciphertext, so each eligible value has
			// to be read back one variable at a time.
			const resolved = await resolveEnvValues(plan.eligible, (entry) =>
				getVercelEnvValue(token, vercelProject.id, entry.id, teamId),
			);

			environmentVariablesSkipped = [...plan.skipped, ...resolved.skipped];

			if (resolved.importable.length > 0) {
				await db.insert(tables.environmentVariable).values(
					resolved.importable.map((entry) => ({
						projectId: project.id,
						key: entry.key,
						value: entry.value,
						kind: EnvironmentVariableKind.SECRET,
						...newConfigVersion(),
					})),
				);
				environmentVariablesImported = resolved.importable.length;
			}
		} catch (error) {
			// The project is already created; a failed env import is reported in
			// the summary rather than rolling the migration back.
			logger.warn("Failed to import Vercel environment variables", {
				projectId: project.id,
				error,
			});
			environmentVariablesSkipped = [
				{
					key: "*",
					reason:
						"Could not read environment variables from Vercel. Add them manually in project settings.",
				},
			];
		}
	}

	let domainsToMove: string[] = [];
	try {
		const domains = await listVercelProjectDomains(
			token,
			vercelProject.id,
			teamId,
		);
		domainsToMove = filterCustomDomains(domains);
	} catch (error) {
		logger.warn("Failed to read Vercel project domains", {
			projectId: project.id,
			error,
		});
	}

	logger.info("Migrated Vercel project to Ploy", {
		userId: user.id,
		organizationId,
		projectId: project.id,
		vercelProjectId: vercelProject.id,
		framework: vercelProject.framework,
		environmentVariablesImported,
		deploymentId,
	});

	return c.json(
		{
			project: {
				id: project.id,
				name: project.name,
				kind: project.kind,
				deploymentUrl: project.deploymentUrl,
			},
			deploymentId,
			summary: {
				framework: mapping.label,
				support: mapping.support,
				note: mapping.note,
				repository: repository.fullName,
				baseDirectory: buildSettings.baseDirectory,
				buildCommand: buildSettings.buildCommand,
				outputDirectory: buildSettings.outputDirectory,
				environmentVariablesImported,
				environmentVariablesSkipped,
				domainsToMove,
			},
		},
		201,
	);
});

export default vercel;

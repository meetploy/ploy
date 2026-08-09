import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { adminMiddleware } from "@/middleware/admin.js";

import {
	getWorkerProcessToggles,
	isWorkerProcessId,
	setWorkerProcessEnabled,
	WORKER_PROCESSES,
} from "@meetploy/cache";
import {
	asc,
	db,
	desc,
	eq,
	OrganizationPlan,
	OrganizationStatus,
	sql,
	tables,
} from "@meetploy/db";

import type { ServerTypes } from "@/vars.js";

export const admin = new OpenAPIHono<ServerTypes>();

admin.use("/*", adminMiddleware);

const SORT_COLUMNS = {
	name: tables.organization.name,
	createdAt: tables.organization.createdAt,
	plan: tables.organization.plan,
	status: tables.organization.status,
	credits: tables.organization.credits,
} as const;

const adminOrganizationSchema = z.object({
	id: z.string(),
	name: z.string(),
	status: z.nativeEnum(OrganizationStatus),
	plan: z.nativeEnum(OrganizationPlan),
	credits: z.string(),
	createdAt: z.date(),
	updatedAt: z.date(),
	memberCount: z.number(),
	projectCount: z.number(),
});

const adminProcessSchema = z.object({
	id: z.string(),
	label: z.string(),
	description: z.string(),
	kind: z.enum(["job", "processor"]),
	enabled: z.boolean(),
});

/**
 * Search terms are plain substrings, so LIKE metacharacters have to be escaped
 * before they get wrapped in wildcards — an unescaped "%" would otherwise turn
 * the filter into a match-everything pattern.
 */
function escapeLikePattern(value: string): string {
	return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

function buildOrganizationSearchFilter(search: string | undefined) {
	const trimmed = search?.trim();
	if (!trimmed) {
		return undefined;
	}

	const textPattern = `%${escapeLikePattern(trimmed.toLowerCase())}%`;
	const idPattern = `%${escapeLikePattern(trimmed)}%`;

	// Column references are spelled out instead of interpolated: drizzle renders
	// a bare `"id"` for an un-joined column, which would bind to the subquery's
	// own tables rather than to the outer organization row.
	return sql`(
		LOWER("organization"."name") LIKE ${textPattern} ESCAPE '\\'
		OR "organization"."id" LIKE ${idPattern} ESCAPE '\\'
		OR EXISTS (
			SELECT 1 FROM "user_organization" uo
			JOIN "user" u ON uo.user_id = u.id
			WHERE uo.organization_id = "organization"."id"
			AND LOWER(u.email) LIKE ${textPattern} ESCAPE '\\'
		)
	)`;
}

const listOrganizations = createRoute({
	method: "get",
	path: "/organizations",
	request: {
		query: z.object({
			limit: z.string().optional(),
			offset: z.string().optional(),
			search: z.string().optional(),
			sortBy: z
				.enum(["name", "createdAt", "plan", "status", "credits"])
				.optional(),
			sortOrder: z.enum(["asc", "desc"]).optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						organizations: z.array(adminOrganizationSchema),
						total: z.number(),
						limit: z.number(),
						offset: z.number(),
					}),
				},
			},
			description: "Paginated list of all organizations on the instance.",
		},
	},
});

admin.openapi(listOrganizations, async (c) => {
	const query = c.req.valid("query");

	const limit = Math.min(
		Math.max(parseInt(query.limit ?? "25", 10) || 25, 1),
		100,
	);
	const offset = Math.max(parseInt(query.offset ?? "0", 10) || 0, 0);
	const sortBy = query.sortBy ?? "createdAt";
	const sortOrder = query.sortOrder ?? "desc";

	const searchFilter = buildOrganizationSearchFilter(query.search);
	const orderBy = sortOrder === "asc" ? asc : desc;

	const memberCount = sql<number>`(
		SELECT COUNT(*) FROM "user_organization" uo
		WHERE uo.organization_id = "organization"."id"
	)`.mapWith(Number);

	const projectCount = sql<number>`(
		SELECT COUNT(*) FROM "project" p
		WHERE p.organization_id = "organization"."id"
	)`.mapWith(Number);

	const [organizations, [totalRow]] = await Promise.all([
		db
			.select({
				id: tables.organization.id,
				name: tables.organization.name,
				status: tables.organization.status,
				plan: tables.organization.plan,
				credits: tables.organization.credits,
				createdAt: tables.organization.createdAt,
				updatedAt: tables.organization.updatedAt,
				memberCount,
				projectCount,
			})
			.from(tables.organization)
			.where(searchFilter)
			.orderBy(orderBy(SORT_COLUMNS[sortBy]))
			.limit(limit)
			.offset(offset),
		db
			.select({ total: sql<number>`COUNT(*)`.mapWith(Number) })
			.from(tables.organization)
			.where(searchFilter),
	]);

	return c.json({
		organizations,
		total: totalRow?.total ?? 0,
		limit,
		offset,
	});
});

const adminOrganizationDetailSchema = adminOrganizationSchema.extend({
	assignedNameservers: z.array(z.string()).nullable(),
	deploymentCount: z.number(),
	members: z.array(
		z.object({
			id: z.string(),
			role: z.string(),
			createdAt: z.date(),
			user: z.object({
				id: z.string(),
				name: z.string().nullable(),
				email: z.string(),
				image: z.string().nullable(),
				emailVerified: z.boolean(),
				createdAt: z.date(),
			}),
		}),
	),
	projects: z.array(
		z.object({
			id: z.string(),
			name: z.string(),
			description: z.string().nullable(),
			status: z.string(),
			kind: z.string(),
			visibility: z.string(),
			deploymentUrl: z.string(),
			createdAt: z.date(),
			updatedAt: z.date(),
			base: z.string().nullable(),
			monorepo: z.boolean(),
			baseDirectory: z.string().nullable(),
			installBase: z.string().nullable(),
			outputDirectory: z.string().nullable(),
			buildCommand: z.string().nullable(),
			buildCommandInInstallBase: z.boolean(),
			ai: z.boolean(),
			logLevel: z.string().nullable(),
			ployConfigPath: z.string().nullable(),
			repository: z
				.object({
					id: z.string(),
					fullName: z.string(),
					defaultBranch: z.string(),
					private: z.boolean(),
					url: z.string(),
				})
				.nullable(),
			latestDeployment: z
				.object({
					id: z.string(),
					status: z.string(),
					branch: z.string(),
					commitSha: z.string(),
					url: z.string(),
					createdAt: z.date(),
				})
				.nullable(),
		}),
	),
});

const getOrganization = createRoute({
	method: "get",
	path: "/organizations/{organizationId}",
	request: {
		params: z.object({
			organizationId: z.string(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						organization: adminOrganizationDetailSchema,
					}),
				},
			},
			description: "Organization details including members and projects.",
		},
	},
});

admin.openapi(getOrganization, async (c) => {
	const { organizationId } = c.req.valid("param");

	const organization = await db.query.organization.findFirst({
		where: {
			id: { eq: organizationId },
		},
		with: {
			userOrganizations: {
				with: {
					user: true,
				},
			},
			projects: {
				with: {
					repository: true,
					latestDeployment: true,
				},
			},
		},
	});

	if (!organization) {
		throw new HTTPException(404, { message: "Organization not found" });
	}

	const [deploymentCountRow] = await db
		.select({ total: sql<number>`COUNT(*)`.mapWith(Number) })
		.from(tables.deployment)
		.innerJoin(
			tables.project,
			eq(tables.deployment.projectId, tables.project.id),
		)
		.where(eq(tables.project.organizationId, organizationId));

	return c.json({
		organization: {
			id: organization.id,
			name: organization.name,
			status: organization.status,
			plan: organization.plan,
			credits: organization.credits,
			createdAt: organization.createdAt,
			updatedAt: organization.updatedAt,
			assignedNameservers: organization.assignedNameservers,
			memberCount: organization.userOrganizations.length,
			projectCount: organization.projects.length,
			deploymentCount: deploymentCountRow?.total ?? 0,
			members: organization.userOrganizations.flatMap((member) =>
				member.user
					? [
							{
								id: member.id,
								role: member.role,
								createdAt: member.createdAt,
								user: {
									id: member.user.id,
									name: member.user.name,
									email: member.user.email,
									image: member.user.image,
									emailVerified: member.user.emailVerified,
									createdAt: member.user.createdAt,
								},
							},
						]
					: [],
			),
			projects: organization.projects.map((project) => ({
				id: project.id,
				name: project.name,
				description: project.description,
				status: project.status,
				kind: project.kind,
				visibility: project.visibility,
				deploymentUrl: project.deploymentUrl,
				createdAt: project.createdAt,
				updatedAt: project.updatedAt,
				base: project.base,
				monorepo: project.monorepo,
				baseDirectory: project.baseDirectory,
				installBase: project.installBase,
				outputDirectory: project.outputDirectory,
				buildCommand: project.buildCommand,
				buildCommandInInstallBase: project.buildCommandInInstallBase,
				ai: project.ai,
				logLevel: project.logLevel,
				ployConfigPath: project.ployConfigPath,
				repository: project.repository
					? {
							id: project.repository.id,
							fullName: project.repository.fullName,
							defaultBranch: project.repository.defaultBranch,
							private: project.repository.private,
							url: project.repository.url,
						}
					: null,
				latestDeployment: project.latestDeployment
					? {
							id: project.latestDeployment.id,
							status: project.latestDeployment.status,
							branch: project.latestDeployment.branch,
							commitSha: project.latestDeployment.commitSha,
							url: project.latestDeployment.url,
							createdAt: project.latestDeployment.createdAt,
						}
					: null,
			})),
		},
	});
});

const listProcesses = createRoute({
	method: "get",
	path: "/processes",
	request: {},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						processes: z.array(adminProcessSchema),
					}),
				},
			},
			description: "Background worker processes and their enabled state.",
		},
	},
});

admin.openapi(listProcesses, async (c) => {
	const toggles = await getWorkerProcessToggles();

	return c.json({
		processes: WORKER_PROCESSES.map((process) => ({
			id: process.id,
			label: process.label,
			description: process.description,
			kind: process.kind,
			enabled: toggles[process.id],
		})),
	});
});

const updateProcess = createRoute({
	method: "patch",
	path: "/processes/{processId}",
	request: {
		params: z.object({
			processId: z.string(),
		}),
		body: {
			content: {
				"application/json": {
					schema: z.object({
						enabled: z.boolean(),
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
						process: adminProcessSchema,
					}),
				},
			},
			description: "Process toggle updated.",
		},
	},
});

admin.openapi(updateProcess, async (c) => {
	const { processId } = c.req.valid("param");
	const { enabled } = c.req.valid("json");

	if (!isWorkerProcessId(processId)) {
		throw new HTTPException(404, { message: "Unknown process" });
	}

	await setWorkerProcessEnabled(processId, enabled);

	const process = WORKER_PROCESSES.find((entry) => entry.id === processId)!;

	return c.json({
		process: {
			id: process.id,
			label: process.label,
			description: process.description,
			kind: process.kind,
			enabled,
		},
	});
});

const getStats = createRoute({
	method: "get",
	path: "/stats",
	request: {},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						organizations: z.number(),
						users: z.number(),
						projects: z.number(),
						deployments: z.number(),
						disabledProcesses: z.number(),
					}),
				},
			},
			description: "Instance-wide counters for the admin overview.",
		},
	},
});

admin.openapi(getStats, async (c) => {
	const [organizations, users, projects, deployments, toggles] =
		await Promise.all([
			db
				.select({ total: sql<number>`COUNT(*)`.mapWith(Number) })
				.from(tables.organization),
			db
				.select({ total: sql<number>`COUNT(*)`.mapWith(Number) })
				.from(tables.user),
			db
				.select({ total: sql<number>`COUNT(*)`.mapWith(Number) })
				.from(tables.project),
			db
				.select({ total: sql<number>`COUNT(*)`.mapWith(Number) })
				.from(tables.deployment),
			getWorkerProcessToggles(),
		]);

	return c.json({
		organizations: organizations[0]?.total ?? 0,
		users: users[0]?.total ?? 0,
		projects: projects[0]?.total ?? 0,
		deployments: deployments[0]?.total ?? 0,
		disabledProcesses: Object.values(toggles).filter((enabled) => !enabled)
			.length,
	});
});

export default admin;

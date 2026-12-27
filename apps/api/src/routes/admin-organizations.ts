import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { adminMiddleware } from "@/middleware/admin.js";
import { escapeLikePattern } from "@/utils/escape-like-pattern.js";

import {
	asc,
	db,
	desc,
	eq,
	getSandboxMachineTypeOrganizations,
	OrganizationPlan,
	OrganizationStatus,
	setSandboxMachineTypeOrganization,
	sql,
	tables,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";
import {
	LOG_RETENTION_DAYS_MAX,
	LOG_RETENTION_DAYS_MIN,
	resolveLogRetentionDays,
} from "@meetploy/shared";

import type { ServerTypes } from "@/vars.js";

export const adminOrganizations = new OpenAPIHono<ServerTypes>();

adminOrganizations.use("/*", adminMiddleware);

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

adminOrganizations.openapi(listOrganizations, async (c) => {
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

const logRetentionSchema = z.object({
	days: z.number(),
	planDefaultDays: z.number(),
	overrideDays: z.number().nullable(),
});

/** Effective log retention, and whether it comes from the plan or an override. */
function logRetentionOf(organization: {
	plan: OrganizationPlan;
	logRetentionDays: number | null;
}): z.infer<typeof logRetentionSchema> {
	return {
		days: resolveLogRetentionDays(
			organization.plan,
			organization.logRetentionDays,
		),
		planDefaultDays: resolveLogRetentionDays(organization.plan, null),
		overrideDays: organization.logRetentionDays,
	};
}

const adminOrganizationDetailSchema = adminOrganizationSchema.extend({
	assignedNameservers: z.array(z.string()).nullable(),
	logRetention: logRetentionSchema,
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

adminOrganizations.openapi(getOrganization, async (c) => {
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
			logRetention: logRetentionOf(organization),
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

const updateOrganizationPlan = createRoute({
	method: "patch",
	path: "/organizations/{organizationId}/plan",
	request: {
		params: z.object({
			organizationId: z.string(),
		}),
		body: {
			content: {
				"application/json": {
					schema: z.object({
						plan: z.nativeEnum(OrganizationPlan),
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
						organization: z.object({
							id: z.string(),
							name: z.string(),
							plan: z.nativeEnum(OrganizationPlan),
							updatedAt: z.date(),
						}),
					}),
				},
			},
			description: "Organization plan overridden.",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Organization not found.",
		},
	},
});

/**
 * Sets the plan on the organization row directly, which is what every paid
 * feature gate reads (`isPaidPlan(organization.plan)`), so an override unlocks
 * Pro without a Stripe subscription and is reverted by setting the plan back.
 */
adminOrganizations.openapi(updateOrganizationPlan, async (c) => {
	const { organizationId } = c.req.valid("param");
	const { plan } = c.req.valid("json");
	const actor = c.get("user");

	const [updated] = await db
		.update(tables.organization)
		.set({ plan })
		.where(eq(tables.organization.id, organizationId))
		.returning();

	if (!updated) {
		throw new HTTPException(404, { message: "Organization not found" });
	}

	logger.info("Admin overrode organization plan", {
		organizationId,
		plan,
		adminEmail: actor?.email,
	});

	return c.json(
		{
			organization: {
				id: updated.id,
				name: updated.name,
				plan: updated.plan,
				updatedAt: updated.updatedAt,
			},
		},
		200,
	);
});

const updateOrganizationLogRetention = createRoute({
	method: "patch",
	path: "/organizations/{organizationId}/log-retention",
	request: {
		params: z.object({
			organizationId: z.string(),
		}),
		body: {
			content: {
				"application/json": {
					schema: z.object({
						// null clears the override and restores the plan default.
						days: z
							.number()
							.int()
							.min(LOG_RETENTION_DAYS_MIN)
							.max(LOG_RETENTION_DAYS_MAX)
							.nullable(),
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
						organization: z.object({
							id: z.string(),
							logRetention: logRetentionSchema,
							updatedAt: z.date(),
						}),
					}),
				},
			},
			description: "Organization log retention updated.",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Organization not found.",
		},
	},
});

/**
 * Overrides how long the organization's request logs, runtime logs, database
 * usage logs, analytics detail, and request diagnostics are kept. The hourly
 * retention jobs read the override on their next run.
 */
adminOrganizations.openapi(updateOrganizationLogRetention, async (c) => {
	const { organizationId } = c.req.valid("param");
	const { days } = c.req.valid("json");
	const actor = c.get("user");

	const [updated] = await db
		.update(tables.organization)
		.set({ logRetentionDays: days })
		.where(eq(tables.organization.id, organizationId))
		.returning();

	if (!updated) {
		throw new HTTPException(404, { message: "Organization not found" });
	}

	logger.info("Admin set organization log retention", {
		organizationId,
		logRetentionDays: days,
		adminEmail: actor?.email,
	});

	return c.json(
		{
			organization: {
				id: updated.id,
				logRetention: logRetentionOf(updated),
				updatedAt: updated.updatedAt,
			},
		},
		200,
	);
});

const sandboxMachineTypesSchema = z.object({
	// Organizations that may ask for a sandbox machine bigger than `small`.
	organizationIds: z.array(z.string()),
});

adminOrganizations.openapi(
	createRoute({
		method: "get",
		path: "/sandbox-machine-types",
		responses: {
			200: {
				content: { "application/json": { schema: sandboxMachineTypesSchema } },
				description:
					"Organizations that may choose the machine size of their sandboxes.",
			},
		},
	}),
	async (c) =>
		c.json(
			{ organizationIds: await getSandboxMachineTypeOrganizations() },
			200,
		),
);

/**
 * Lets an organization choose sandbox machines above `small`, or stops it. Ploy
 * pays the provider for the size without billing it. The sandbox service reads
 * the list on every start and resume, so a change needs no release.
 */
adminOrganizations.openapi(
	createRoute({
		method: "patch",
		path: "/organizations/{organizationId}/sandbox-machine-types",
		request: {
			params: z.object({ organizationId: z.string() }),
			body: {
				required: true,
				content: {
					"application/json": {
						schema: z.object({ allowed: z.boolean() }).strict(),
					},
				},
			},
		},
		responses: {
			200: {
				content: { "application/json": { schema: sandboxMachineTypesSchema } },
				description: "The list after the change.",
			},
			404: {
				content: {
					"application/json": { schema: z.object({ message: z.string() }) },
				},
				description: "Organization not found.",
			},
		},
	}),
	async (c) => {
		const { organizationId } = c.req.valid("param");
		const { allowed } = c.req.valid("json");
		const organization = await db.query.organization.findFirst({
			where: { id: organizationId },
			columns: { id: true },
		});
		if (!organization) {
			throw new HTTPException(404, { message: "Organization not found" });
		}
		await setSandboxMachineTypeOrganization(organizationId, allowed);
		logger.info("Admin set organization sandbox machine types", {
			organizationId,
			allowed,
			adminEmail: c.get("user")?.email,
		});
		// What is in effect, which a row disabled by hand keeps empty.
		return c.json(
			{ organizationIds: await getSandboxMachineTypeOrganizations() },
			200,
		);
	},
);

export default adminOrganizations;

import { randomInt } from "node:crypto";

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
	and,
	asc,
	db,
	desc,
	eq,
	OrganizationPlan,
	OrganizationStatus,
	sql,
	tables,
	type SQL,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";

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
admin.openapi(updateOrganizationPlan, async (c) => {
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

const INVITE_CODE_DIGITS = 8;
const MAX_BULK_INVITE_CODES = 50;

const adminInviteCodeSchema = z.object({
	id: z.string(),
	code: z.string(),
	description: z.string().nullable(),
	createdAt: z.date(),
	used: z.boolean(),
	usedAt: z.date().nullable(),
	usedBy: z
		.object({
			id: z.string(),
			name: z.string().nullable(),
			email: z.string(),
		})
		.nullable(),
});

/**
 * Generated codes are numeric so they're easy to read out or type on a phone.
 * Uniqueness is enforced by the column's unique constraint rather than a
 * read-then-write check, so two concurrent bulk creates can't hand out the
 * same code.
 */
function generateInviteCode(): string {
	return String(randomInt(0, 10 ** INVITE_CODE_DIGITS)).padStart(
		INVITE_CODE_DIGITS,
		"0",
	);
}

/**
 * Returns a fresh SQL fragment on every call — drizzle mutates the AST of a
 * fragment when it is embedded, so a shared instance can't be reused across
 * several queries.
 */
function inviteCodeUsedExists(): SQL {
	return sql`EXISTS (
		SELECT 1 FROM "invite_code_usage" icu
		WHERE icu.invite_code_id = "invite_code"."id"
	)`;
}

function buildInviteCodeFilter(
	search: string | undefined,
	status: "all" | "used" | "unused",
): SQL | undefined {
	const filters: SQL[] = [];

	const trimmed = search?.trim();
	if (trimmed) {
		const pattern = `%${escapeLikePattern(trimmed.toLowerCase())}%`;
		filters.push(sql`(
			LOWER("invite_code"."code") LIKE ${pattern} ESCAPE '\\'
			OR LOWER(COALESCE("invite_code"."description", '')) LIKE ${pattern} ESCAPE '\\'
		)`);
	}

	if (status === "used") {
		filters.push(inviteCodeUsedExists());
	} else if (status === "unused") {
		filters.push(sql`NOT ${inviteCodeUsedExists()}`);
	}

	if (filters.length === 0) {
		return undefined;
	}

	return and(...filters);
}

const listInviteCodes = createRoute({
	method: "get",
	path: "/invite-codes",
	request: {
		query: z.object({
			limit: z.string().optional(),
			offset: z.string().optional(),
			search: z.string().optional(),
			status: z.enum(["all", "used", "unused"]).optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						inviteCodes: z.array(adminInviteCodeSchema),
						total: z.number(),
						limit: z.number(),
						offset: z.number(),
						stats: z.object({
							total: z.number(),
							used: z.number(),
							unused: z.number(),
						}),
					}),
				},
			},
			description: "Paginated list of signup invite codes.",
		},
	},
});

admin.openapi(listInviteCodes, async (c) => {
	const query = c.req.valid("query");

	const limit = Math.min(
		Math.max(parseInt(query.limit ?? "25", 10) || 25, 1),
		100,
	);
	const offset = Math.max(parseInt(query.offset ?? "0", 10) || 0, 0);
	const status = query.status ?? "all";
	const filter = buildInviteCodeFilter(query.search, status);

	// A code is single-use: both the validate endpoint and the sign-up hook
	// reject a code that already has a usage row, so this join matches at most
	// one row per code.
	const [rows, [totalRow], [statsRow]] = await Promise.all([
		db
			.select({
				id: tables.inviteCode.id,
				code: tables.inviteCode.code,
				description: tables.inviteCode.description,
				createdAt: tables.inviteCode.createdAt,
				usedAt: tables.inviteCodeUsage.usedAt,
				userId: tables.user.id,
				userName: tables.user.name,
				userEmail: tables.user.email,
			})
			.from(tables.inviteCode)
			.leftJoin(
				tables.inviteCodeUsage,
				eq(tables.inviteCodeUsage.inviteCodeId, tables.inviteCode.id),
			)
			.leftJoin(tables.user, eq(tables.user.id, tables.inviteCodeUsage.userId))
			.where(filter)
			.orderBy(desc(tables.inviteCode.createdAt))
			.limit(limit)
			.offset(offset),
		db
			.select({ total: sql<number>`COUNT(*)`.mapWith(Number) })
			.from(tables.inviteCode)
			.where(filter),
		db
			.select({
				total: sql<number>`COUNT(*)`.mapWith(Number),
				used: sql<number>`COUNT(*) FILTER (WHERE ${inviteCodeUsedExists()})`.mapWith(
					Number,
				),
			})
			.from(tables.inviteCode),
	]);

	const total = statsRow?.total ?? 0;
	const used = statsRow?.used ?? 0;

	return c.json({
		inviteCodes: rows.map((row) => ({
			id: row.id,
			code: row.code,
			description: row.description,
			createdAt: row.createdAt,
			used: row.usedAt !== null,
			usedAt: row.usedAt,
			usedBy:
				row.userId && row.userEmail
					? { id: row.userId, name: row.userName, email: row.userEmail }
					: null,
		})),
		total: totalRow?.total ?? 0,
		limit,
		offset,
		stats: { total, used, unused: total - used },
	});
});

const createInviteCodesSchema = z.object({
	/** Omit to have Ploy generate the code. */
	code: z
		.string()
		.trim()
		.min(3, "Code must be at least 3 characters")
		.max(64, "Code must be at most 64 characters")
		.regex(
			/^[A-Za-z0-9._-]+$/,
			"Code may only contain letters, digits, dots, dashes and underscores",
		)
		.optional(),
	description: z.string().trim().max(255).optional(),
	/** Only valid when `code` is omitted. */
	count: z.number().int().min(1).max(MAX_BULK_INVITE_CODES).optional(),
});

const createInviteCodes = createRoute({
	method: "post",
	path: "/invite-codes",
	request: {
		body: {
			content: {
				"application/json": {
					schema: createInviteCodesSchema,
				},
			},
		},
	},
	responses: {
		201: {
			content: {
				"application/json": {
					schema: z.object({
						inviteCodes: z.array(adminInviteCodeSchema),
					}),
				},
			},
			description: "Invite codes created successfully.",
		},
		400: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Invalid request.",
		},
		409: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Invite code already exists.",
		},
	},
});

admin.openapi(createInviteCodes, async (c) => {
	const body = c.req.valid("json");
	const description = body.description?.trim() || null;

	if (body.code) {
		if ((body.count ?? 1) > 1) {
			throw new HTTPException(400, {
				message: "A custom code creates a single invite code",
			});
		}

		const [created] = await db
			.insert(tables.inviteCode)
			.values({ code: body.code, description })
			.onConflictDoNothing({ target: tables.inviteCode.code })
			.returning();

		if (!created) {
			throw new HTTPException(409, { message: "Invite code already exists" });
		}

		return c.json(
			{
				inviteCodes: [
					{
						id: created.id,
						code: created.code,
						description: created.description,
						createdAt: created.createdAt,
						used: false,
						usedAt: null,
						usedBy: null,
					},
				],
			},
			201,
		);
	}

	const requested = body.count ?? 1;
	const created: (typeof tables.inviteCode.$inferSelect)[] = [];

	// A collision with an existing code drops that row instead of failing the
	// statement, so the shortfall is retried with fresh codes rather than
	// losing the whole batch.
	for (let attempt = 0; attempt < 5 && created.length < requested; attempt++) {
		const candidates = new Set<string>();
		while (candidates.size < requested - created.length) {
			candidates.add(generateInviteCode());
		}

		const rows = await db
			.insert(tables.inviteCode)
			.values([...candidates].map((code) => ({ code, description })))
			.onConflictDoNothing({ target: tables.inviteCode.code })
			.returning();

		created.push(...rows);
	}

	if (created.length < requested) {
		throw new HTTPException(409, {
			message: "Could not generate enough unique invite codes, please retry",
		});
	}

	return c.json(
		{
			inviteCodes: created.map((row) => ({
				id: row.id,
				code: row.code,
				description: row.description,
				createdAt: row.createdAt,
				used: false,
				usedAt: null,
				usedBy: null,
			})),
		},
		201,
	);
});

export default admin;

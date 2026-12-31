import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { activatedAtForNewOrganization } from "@/lib/billing.js";
import { lockOrganizations } from "@/lib/organization-owners.js";
import { assertOrganizationMember } from "@/middleware/organization-role.js";
import { organizationAuthImport } from "@/routes/organization-auth-import.js";
import { organizationAuthProviderImport } from "@/routes/organization-auth-provider-import.js";
import { organizationAuthUsers } from "@/routes/organization-auth-users.js";
import {
	buildProjectUrls,
	projectUrlsSchema,
} from "@/utils/deployment-urls.js";

import {
	AuthProvider,
	db,
	eq,
	sql,
	BuildMachineType,
	CronExecutionStatus,
	EmailDomainStatus,
	MessageStatus,
	OrganizationPlan,
	OrganizationRole,
	OrganizationStatus,
	ProjectStatus,
	tables,
	WorkflowExecutionStatus,
	WorkflowStepExecutionStatus,
} from "@meetploy/db";
import {
	AUTH_ALLOWED_SIGNUP_EMAIL_LIMITS,
	AUTH_BLOCKED_EMAIL_DOMAIN_LIMITS,
	AUTH_DISPLAY_NAME_MAX_LENGTH,
	AUTH_EMAIL_KINDS,
	AUTH_EMAIL_TEMPLATE_LIMITS,
	AUTH_SESSION_LIMITS,
	authAppName,
	authSessionSettingsError,
	AUTH_PROVIDER_IDENTITY_SCOPES,
	AUTH_SCOPE_LIMITS,
	canManageOrganization,
	isDevAiSandboxProject,
	isValidAuthScope,
	normalizeAuthDisplayName,
	normalizeAuthEmailTemplates,
	normalizeAllowedSignupEmail,
	normalizeBlockedEmailDomain,
	authSessionUpdateAge,
	supportsCustomAuthScopes,
} from "@meetploy/shared";
import {
	projectCookieDomainError,
	projectCookieDomainOptions,
	triggerCronBinding,
} from "@meetploy/tools";
import { normalizeCookieDomain, previewAuthEmail } from "@meetploy/tools/auth";

import type { Transaction } from "@/lib/organization-owners.js";
import type { ServerTypes } from "@/vars.js";
import type { DeploymentStatus } from "@meetploy/db";

export const organization = new OpenAPIHono<ServerTypes>();

// Define schemas directly with Zod instead of using createSelectSchema
const organizationSchema = z.object({
	id: z.string(),
	createdAt: z.date(),
	updatedAt: z.date(),
	name: z.string(),
	status: z.enum(["active", "inactive", "deleted"]),
	plan: z.nativeEnum(OrganizationPlan),
	credits: z.string(),
	assignedNameservers: z.array(z.string()).nullable(),
	buildMachineType: z.nativeEnum(BuildMachineType).nullable().openapi({
		description:
			"Build sandbox size for the organization's deployments. null uses the platform default.",
	}),
	userRole: z.nativeEnum(OrganizationRole),
});

const organizationMemberSchema = z.object({
	id: z.string(),
	userId: z.string(),
	organizationId: z.string(),
	role: z.nativeEnum(OrganizationRole),
	createdAt: z.date(),
	updatedAt: z.date(),
	user: z.object({
		id: z.string(),
		name: z.string().nullable(),
		email: z.string(),
		image: z.string().nullable(),
	}),
});

const projectSchema = z.object({
	id: z.string(),
	createdAt: z.date(),
	updatedAt: z.date(),
	name: z.string(),
	organizationId: z.string(),
	repositoryId: z.string().nullable(),
	description: z.string().nullable(),
	visibility: z.enum(["public", "private"]),
	status: z.enum(["active", "inactive", "deleted"]),
	kind: z.enum(["static", "dynamic"]),
	deploymentUrl: z.string(),
	latestDeploymentId: z.string().nullable(),
	base: z.string().nullable(),
	monorepo: z.boolean(),
	baseDirectory: z.string().nullable(),
	installBase: z.string().nullable(),
	outputDirectory: z.string().nullable(),
	buildCommand: z.string().nullable(),
	buildCommandInInstallBase: z.boolean(),
	ai: z.boolean(),
	logLevel: z.enum(["trace", "debug", "info", "warn", "error"]).nullable(),
	ployConfigPath: z.string().nullable(),
	deployIgnoredBranches: z.string().nullable(),
	deploySkipMarkers: z.array(z.string()),
	deploymentProtection: z.enum(["none", "previews", "all"]),
	requestLogs: z.enum(["full", "off"]),
	latestDeployment: z
		.object({
			id: z.string(),
			status: z.enum([
				"pending",
				"syncing",
				"building",
				"uploading",
				"success",
				"failure",
				"timeout",
				"canceled",
			]),
			url: z.string(),
			createdAt: z.date(),
		})
		.nullable()
		.optional(),
	defaultBranchCustomDomain: z.string().nullable().optional(),
	urls: projectUrlsSchema.optional(),
});

const createOrganizationSchema = z.object({
	name: z.string().min(1).max(255),
});

const updateOrganizationSchema = z.object({
	name: z.string().min(1).max(255).optional(),
	buildMachineType: z.nativeEnum(BuildMachineType).nullable().optional(),
});

const getOrganizations = createRoute({
	method: "get",
	path: "/",
	request: {},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						organizations: z.array(organizationSchema).openapi({}),
					}),
				},
			},
			description: "List of organizations the user belongs to",
		},
	},
});

organization.openapi(getOrganizations, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const userOrganizations = await db.query.userOrganization.findMany({
		where: {
			userId: user.id,
		},
		with: {
			organization: true,
		},
	});

	const organizations = userOrganizations
		.map((uo) => ({
			...uo.organization!,
			userRole: uo.role,
		}))
		.filter((org) => org.status !== OrganizationStatus.DELETED);

	return c.json({
		organizations,
	});
});

const getOrganization = createRoute({
	method: "get",
	path: "/{id}",
	request: {
		params: z.object({
			id: z.string(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						organization: organizationSchema.openapi({}),
					}),
				},
			},
			description: "Organization details",
		},
	},
});

organization.openapi(getOrganization, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const { id } = c.req.param();

	const userOrganization = await db.query.userOrganization.findFirst({
		where: {
			userId: {
				eq: user.id,
			},
			organizationId: {
				eq: id,
			},
		},
		with: {
			organization: true,
		},
	});

	if (
		!userOrganization ||
		!userOrganization.organization ||
		userOrganization.organization.status === OrganizationStatus.DELETED
	) {
		throw new HTTPException(404, {
			message: "Organization not found",
		});
	}

	return c.json({
		organization: {
			id: userOrganization.organization.id,
			createdAt: userOrganization.organization.createdAt,
			updatedAt: userOrganization.organization.updatedAt,
			name: userOrganization.organization.name,
			status: userOrganization.organization.status,
			plan: userOrganization.organization.plan,
			credits: userOrganization.organization.credits,
			assignedNameservers: userOrganization.organization.assignedNameservers,
			buildMachineType: userOrganization.organization.buildMachineType,
			userRole: userOrganization.role,
		},
	});
});

const getProjects = createRoute({
	method: "get",
	path: "/{id}/projects",
	request: {
		params: z.object({
			id: z.string(),
		}),
		query: z.object({
			search: z.string().optional(),
			sort: z.enum(["createdAt", "updatedAt", "name"]).optional(),
			order: z.enum(["asc", "desc"]).optional(),
			limit: z.string().optional(),
			offset: z.string().optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						projects: z.array(projectSchema).openapi({}),
						total: z.number(),
						limit: z.number(),
						offset: z.number(),
					}),
				},
			},
			description: "List of projects for the specified organization",
		},
	},
});

organization.openapi(getProjects, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const { id } = c.req.param();
	const {
		search,
		sort = "updatedAt",
		order = "desc",
		limit: limitStr,
		offset: offsetStr,
	} = c.req.valid("query");

	const paginated = limitStr !== undefined;
	const offset = Math.max(0, parseInt(offsetStr ?? "0", 10));

	const userOrganization = await db.query.userOrganization.findFirst({
		where: {
			userId: {
				eq: user.id,
			},
			organizationId: {
				eq: id,
			},
		},
	});

	if (!userOrganization) {
		throw new HTTPException(403, {
			message: "You do not have access to this organization",
		});
	}

	const trimmedSearch = search?.trim();

	const projects = await db.query.project.findMany({
		where: {
			organizationId: {
				eq: id,
			},
			status: {
				ne: ProjectStatus.DELETED,
			},
			...(trimmedSearch ? { name: { ilike: `%${trimmedSearch}%` } } : {}),
		},
		with: {
			repository: true,
		},
		orderBy: {
			[sort]: order,
		},
	});
	const visibleProjects = projects.filter(
		(project) => !isDevAiSandboxProject(project),
	);

	const total = visibleProjects.length;
	const limit = paginated
		? Math.min(Math.max(1, parseInt(limitStr, 10)), 100)
		: total;
	const pageProjects = paginated
		? visibleProjects.slice(offset, offset + limit)
		: visibleProjects;

	interface LatestDeploymentRow {
		id: string;
		projectId: string;
		status: DeploymentStatus;
		url: string;
		createdAt: Date;
	}

	const projectBranches = pageProjects.flatMap((project) =>
		project.repository
			? [{ projectId: project.id, branch: project.repository.defaultBranch }]
			: [],
	);
	const branchPairs = sql.join(
		projectBranches.map(
			({ projectId, branch }) => sql`(${projectId}, ${branch})`,
		),
		sql`, `,
	);

	const [latestDeploymentResult, customDomains] = await Promise.all([
		projectBranches.length === 0
			? Promise.resolve({ rows: [] })
			: db.execute(sql`
				select distinct on (project_id)
					id,
					project_id as "projectId",
					status,
					url,
					created_at as "createdAt"
				from deployment
				where (project_id, branch) in (${branchPairs})
				order by project_id, created_at desc
			`),
		pageProjects.length === 0
			? Promise.resolve([])
			: db.query.customDomain.findMany({
					where: {
						verified: true,
						branch: { isNotNull: true },
						projectId: { in: pageProjects.map((project) => project.id) },
					},
					columns: {
						projectId: true,
						domain: true,
						branch: true,
					},
					orderBy: { createdAt: "asc" },
				}),
	]);

	const latestDeploymentByProject = new Map(
		(latestDeploymentResult.rows as unknown as LatestDeploymentRow[]).map(
			(deployment) => [deployment.projectId, deployment],
		),
	);
	const projectsWithDeployments = pageProjects.map((project) => {
		const domains = customDomains.filter(
			(domain) => domain.projectId === project.id,
		);
		return {
			...project,
			latestDeployment: latestDeploymentByProject.get(project.id) ?? null,
			defaultBranchCustomDomain:
				domains.find(
					(domain) => domain.branch === project.repository?.defaultBranch,
				)?.domain ?? null,
			urls: buildProjectUrls(
				project.deploymentUrl,
				domains.map((domain) => domain.domain),
			),
		};
	});

	return c.json({
		projects: projectsWithDeployments,
		total,
		limit,
		offset,
	});
});

const createOrganization = createRoute({
	method: "post",
	path: "/",
	request: {
		body: {
			content: {
				"application/json": {
					schema: createOrganizationSchema,
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						organization: organizationSchema.openapi({}),
					}),
				},
			},
			description: "Organization created successfully.",
		},
	},
});

organization.openapi(createOrganization, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const { name } = c.req.valid("json");

	// Get user's existing organizations to check limits
	const userOrganizations = await db.query.userOrganization.findMany({
		where: {
			userId: user.id,
		},
		with: {
			organization: true,
		},
	});

	// Filter out deleted organizations
	const activeUserOrganizations = userOrganizations.filter(
		(uo) => uo.organization?.status !== OrganizationStatus.DELETED,
	);
	const activeOrganizations = activeUserOrganizations.map(
		(uo) => uo.organization!,
	);

	// Owners of an enterprise organization get a higher limit
	const isEnterpriseOwner = activeUserOrganizations.some(
		(uo) =>
			uo.role === OrganizationRole.OWNER &&
			uo.organization?.plan === OrganizationPlan.ENTERPRISE,
	);
	const orgsLimit = isEnterpriseOwner ? 10 : 3;

	if (activeOrganizations.length >= orgsLimit) {
		throw new HTTPException(403, {
			message: `You have reached the limit of ${orgsLimit} organizations. Please reach out to support to increase this limit.`,
		});
	}

	const newOrganization = await db.transaction(async (tx) => {
		const [created] = await tx
			.insert(tables.organization)
			.values({
				name,
				activatedAt: await activatedAtForNewOrganization(tx, user.id),
			})
			.returning();

		await tx.insert(tables.userOrganization).values({
			userId: user.id,
			organizationId: created.id,
			role: OrganizationRole.OWNER,
		});
		return created;
	});

	return c.json({
		organization: {
			...newOrganization,
			userRole: OrganizationRole.OWNER,
		},
	});
});

const updateOrganization = createRoute({
	method: "patch",
	path: "/{id}",
	request: {
		params: z.object({
			id: z.string(),
		}),
		body: {
			content: {
				"application/json": {
					schema: updateOrganizationSchema,
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
						organization: organizationSchema.openapi({}),
					}),
				},
			},
			description: "Organization updated successfully.",
		},
		401: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Unauthorized.",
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

organization.openapi(updateOrganization, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const { id } = c.req.param();
	const { name, buildMachineType } = c.req.valid("json");

	const userOrganization = await db.query.userOrganization.findFirst({
		where: {
			userId: {
				eq: user.id,
			},
			organizationId: {
				eq: id,
			},
		},
		with: {
			organization: true,
		},
	});

	if (
		!userOrganization ||
		userOrganization.organization?.status === OrganizationStatus.DELETED
	) {
		throw new HTTPException(404, {
			message: "Organization not found",
		});
	}

	if (
		userOrganization.role !== OrganizationRole.OWNER &&
		userOrganization.role !== OrganizationRole.ADMIN
	) {
		throw new HTTPException(403, {
			message: "Only owners and admins can update organization settings",
		});
	}

	const updateData: Partial<typeof tables.organization.$inferInsert> = {};
	if (name !== undefined) {
		updateData.name = name;
	}
	if (buildMachineType !== undefined) {
		updateData.buildMachineType = buildMachineType;
	}

	const [updatedOrganization] = await db
		.update(tables.organization)
		.set(updateData)
		.where(eq(tables.organization.id, id))
		.returning();

	return c.json({
		message: "Organization updated successfully",
		organization: {
			...updatedOrganization,
			userRole: userOrganization.role,
		},
	});
});

const deleteOrganization = createRoute({
	method: "delete",
	path: "/{id}",
	request: {
		params: z.object({
			id: z.string(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Organization deleted successfully.",
		},
		401: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Unauthorized.",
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

organization.openapi(deleteOrganization, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const { id } = c.req.param();

	const userOrganization = await db.query.userOrganization.findFirst({
		where: {
			userId: {
				eq: user.id,
			},
			organizationId: {
				eq: id,
			},
		},
		with: {
			organization: true,
		},
	});

	if (
		!userOrganization ||
		userOrganization.organization?.status === OrganizationStatus.DELETED
	) {
		throw new HTTPException(404, {
			message: "Organization not found",
		});
	}

	if (userOrganization.role !== OrganizationRole.OWNER) {
		throw new HTTPException(403, {
			message: "Only owners can delete organizations",
		});
	}

	await db
		.update(tables.organization)
		.set({
			status: OrganizationStatus.DELETED,
		})
		.where(eq(tables.organization.id, id));

	return c.json({
		message: "Organization deleted successfully",
	});
});

const getOrganizationMembers = createRoute({
	method: "get",
	path: "/{id}/members",
	request: {
		params: z.object({
			id: z.string(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						members: z.array(organizationMemberSchema).openapi({}),
					}),
				},
			},
			description: "List of organization members",
		},
	},
});

organization.openapi(getOrganizationMembers, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const { id } = c.req.param();

	const userOrganization = await db.query.userOrganization.findFirst({
		where: {
			userId: {
				eq: user.id,
			},
			organizationId: {
				eq: id,
			},
		},
	});

	if (!userOrganization) {
		throw new HTTPException(403, {
			message: "You do not have access to this organization",
		});
	}

	const members = await db.query.userOrganization.findMany({
		where: {
			organizationId: {
				eq: id,
			},
		},
		with: {
			user: true,
		},
		orderBy: (userOrganization, { desc }) => [desc(userOrganization.createdAt)],
	});

	return c.json({
		members: members.map((member) => ({
			id: member.id,
			userId: member.userId,
			organizationId: member.organizationId,
			role: member.role,
			createdAt: member.createdAt,
			updatedAt: member.updatedAt,
			user: {
				id: member.user!.id,
				name: member.user!.name,
				email: member.user!.email,
				image: member.user!.image,
			},
		})),
	});
});

const addOrganizationMember = createRoute({
	method: "post",
	path: "/{id}/members",
	request: {
		params: z.object({
			id: z.string(),
		}),
		body: {
			required: true,
			content: {
				"application/json": {
					schema: z.object({
						email: z.string().email(),
						role: z.nativeEnum(OrganizationRole),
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
						message: z.string(),
						member: organizationMemberSchema.openapi({}),
					}),
				},
			},
			description: "Member added successfully",
		},
	},
});

organization.openapi(addOrganizationMember, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const { id } = c.req.param();
	const { email, role } = c.req.valid("json") as {
		email: string;
		role: OrganizationRole;
	};

	const userOrganization = await db.query.userOrganization.findFirst({
		where: {
			userId: {
				eq: user.id,
			},
			organizationId: {
				eq: id,
			},
		},
	});

	if (!userOrganization) {
		throw new HTTPException(403, {
			message: "You do not have access to this organization",
		});
	}

	if (
		userOrganization.role !== OrganizationRole.OWNER &&
		userOrganization.role !== OrganizationRole.ADMIN
	) {
		throw new HTTPException(403, {
			message: "Only owners and admins can add members",
		});
	}

	if (
		role === OrganizationRole.OWNER &&
		userOrganization.role !== OrganizationRole.OWNER
	) {
		throw new HTTPException(403, {
			message: "Only owners can add other owners",
		});
	}

	const invitedUser = await db.query.user.findFirst({
		where: {
			email: {
				eq: email,
			},
		},
	});

	if (!invitedUser) {
		throw new HTTPException(404, {
			message: "User not found. The user must have an existing account.",
		});
	}

	const existingMember = await db.query.userOrganization.findFirst({
		where: {
			userId: {
				eq: invitedUser.id,
			},
			organizationId: {
				eq: id,
			},
		},
	});

	if (existingMember) {
		throw new HTTPException(400, {
			message: "User is already a member of this organization",
		});
	}

	const [newMember] = await db
		.insert(tables.userOrganization)
		.values({
			userId: invitedUser.id,
			organizationId: id,
			role,
		})
		.returning();

	const memberWithUser = await db.query.userOrganization.findFirst({
		where: {
			id: {
				eq: newMember.id,
			},
		},
		with: {
			user: true,
		},
	});

	return c.json({
		message: "Member added successfully",
		member: {
			id: memberWithUser!.id,
			userId: memberWithUser!.userId,
			organizationId: memberWithUser!.organizationId,
			role: memberWithUser!.role,
			createdAt: memberWithUser!.createdAt,
			updatedAt: memberWithUser!.updatedAt,
			user: {
				id: memberWithUser!.user!.id,
				name: memberWithUser!.user!.name,
				email: memberWithUser!.user!.email,
				image: memberWithUser!.user!.image,
			},
		},
	});
});

const LAST_OWNER_MESSAGE =
	"An organization must keep at least one owner. Make another member an owner first.";

const lastOwnerResponse = {
	content: {
		"application/json": {
			schema: z.object({
				message: z.string(),
			}),
		},
	},
	description: "The member is the organization's last owner",
};

/**
 * Runs `change` unless it would leave the organization without an owner.
 * Locks the organization row and rereads the owners, so a role read before the
 * lock cannot let concurrent demotions and removals drop the last owner, or let
 * a member who is no longer an owner change an owner.
 */
async function keepingAnOwner(
	organizationId: string,
	memberId: string,
	actorUserId: string,
	ownerOnlyMessage: string,
	change: (tx: Transaction) => Promise<void>,
): Promise<void> {
	await db.transaction(async (tx) => {
		await lockOrganizations(tx, [organizationId]);

		const owners = await tx.query.userOrganization.findMany({
			where: {
				organizationId: { eq: organizationId },
				role: OrganizationRole.OWNER,
			},
			columns: { id: true, userId: true },
		});

		if (owners.some((owner) => owner.id === memberId)) {
			if (!owners.some((owner) => owner.userId === actorUserId)) {
				throw new HTTPException(403, { message: ownerOnlyMessage });
			}
			if (owners.length === 1) {
				throw new HTTPException(409, { message: LAST_OWNER_MESSAGE });
			}
		}

		await change(tx);
	});
}

const updateOrganizationMember = createRoute({
	method: "patch",
	path: "/{id}/members/{memberId}",
	request: {
		params: z.object({
			id: z.string(),
			memberId: z.string(),
		}),
		body: {
			content: {
				"application/json": {
					schema: z.object({
						role: z.nativeEnum(OrganizationRole),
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
						message: z.string(),
						member: organizationMemberSchema.openapi({}),
					}),
				},
			},
			description: "Member role updated successfully",
		},
		409: lastOwnerResponse,
	},
});

organization.openapi(updateOrganizationMember, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const { id, memberId } = c.req.param();
	const { role } = c.req.valid("json") as { role: OrganizationRole };

	const userOrganization = await db.query.userOrganization.findFirst({
		where: {
			userId: {
				eq: user.id,
			},
			organizationId: {
				eq: id,
			},
		},
	});

	if (!userOrganization) {
		throw new HTTPException(403, {
			message: "You do not have access to this organization",
		});
	}

	const targetMember = await db.query.userOrganization.findFirst({
		where: {
			id: {
				eq: memberId,
			},
			organizationId: {
				eq: id,
			},
		},
	});

	if (!targetMember) {
		throw new HTTPException(404, {
			message: "Member not found",
		});
	}

	if (
		userOrganization.role !== OrganizationRole.OWNER &&
		userOrganization.role !== OrganizationRole.ADMIN
	) {
		throw new HTTPException(403, {
			message: "Only owners and admins can manage members",
		});
	}

	if (
		targetMember.role === OrganizationRole.OWNER &&
		userOrganization.role !== OrganizationRole.OWNER
	) {
		throw new HTTPException(403, {
			message: "Only owners can modify owner permissions",
		});
	}

	if (
		role === OrganizationRole.OWNER &&
		userOrganization.role !== OrganizationRole.OWNER
	) {
		throw new HTTPException(403, {
			message: "Only owners can grant owner permissions",
		});
	}

	const updateRole = async (tx: Transaction | typeof db) => {
		await tx
			.update(tables.userOrganization)
			.set({ role })
			.where(eq(tables.userOrganization.id, memberId));
	};

	if (role !== OrganizationRole.OWNER) {
		await keepingAnOwner(
			id,
			memberId,
			user.id,
			"Only owners can modify owner permissions",
			updateRole,
		);
	} else {
		await updateRole(db);
	}

	const updatedMember = await db.query.userOrganization.findFirst({
		where: {
			id: {
				eq: memberId,
			},
		},
		with: {
			user: true,
		},
	});

	return c.json({
		message: "Member role updated successfully",
		member: {
			id: updatedMember!.id,
			userId: updatedMember!.userId,
			organizationId: updatedMember!.organizationId,
			role: updatedMember!.role,
			createdAt: updatedMember!.createdAt,
			updatedAt: updatedMember!.updatedAt,
			user: {
				id: updatedMember!.user!.id,
				name: updatedMember!.user!.name,
				email: updatedMember!.user!.email,
				image: updatedMember!.user!.image,
			},
		},
	});
});

const databaseSchema = z.object({
	id: z.string(),
	name: z.string(),
	region: z.string(),
	createdAt: z.coerce.date(),
	updatedAt: z.coerce.date(),
});

const getOrganizationDatabases = createRoute({
	method: "get",
	path: "/{id}/databases",
	request: {
		params: z.object({
			id: z.string(),
		}),
		query: z.object({
			projectId: z.string().optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						databases: z.array(databaseSchema).openapi({}),
					}),
				},
			},
			description: "List of databases for the organization",
		},
	},
});

organization.openapi(getOrganizationDatabases, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const { id } = c.req.param();
	const { projectId } = c.req.query();

	const userOrganization = await db.query.userOrganization.findFirst({
		where: {
			userId: user.id,
			organizationId: id,
		},
	});

	if (!userOrganization) {
		throw new HTTPException(403, {
			message: "You do not have access to this organization",
		});
	}

	// If projectId is provided, filter databases that are bound to the project
	if (projectId) {
		const project = await db.query.project.findFirst({
			where: {
				id: projectId,
				organizationId: id,
			},
		});

		if (!project) {
			throw new HTTPException(404, {
				message: "Project not found",
			});
		}

		const bindings = await db.query.projectDatabaseBinding.findMany({
			where: {
				projectId,
			},
			with: {
				database: true,
			},
		});

		const projectDatabases = bindings
			.filter((b) => b.database !== null)
			.map((b) => ({
				id: b.database!.id,
				name: b.database!.name,
				region: b.database!.region,
				createdAt: b.database!.createdAt,
				updatedAt: b.database!.updatedAt,
			}))
			.sort(
				(a, b) =>
					new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
			);

		return c.json({
			databases: projectDatabases,
		});
	}

	const databases = await db.query.database.findMany({
		where: {
			organizationId: id,
		},
		orderBy: (database, { desc }) => [desc(database.createdAt)],
	});

	return c.json({
		databases: databases.map((database) => ({
			id: database.id,
			name: database.name,
			region: database.region,
			createdAt: database.createdAt,
			updatedAt: database.updatedAt,
		})),
	});
});

const queueSchema = z.object({
	id: z.string(),
	name: z.string(),
	maxAttempts: z.number(),
	visibilityTimeoutSeconds: z.number(),
	createdAt: z.coerce.date(),
	updatedAt: z.coerce.date(),
});

const getOrganizationQueues = createRoute({
	method: "get",
	path: "/{id}/queues",
	request: {
		params: z.object({
			id: z.string(),
		}),
		query: z.object({
			projectId: z.string().optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						queues: z.array(queueSchema).openapi({}),
					}),
				},
			},
			description: "List of queues for the organization",
		},
	},
});

organization.openapi(getOrganizationQueues, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const { id } = c.req.param();
	const { projectId } = c.req.query();

	const userOrganization = await db.query.userOrganization.findFirst({
		where: {
			userId: user.id,
			organizationId: id,
		},
	});

	if (!userOrganization) {
		throw new HTTPException(403, {
			message: "You do not have access to this organization",
		});
	}

	if (projectId) {
		const project = await db.query.project.findFirst({
			where: {
				id: projectId,
				organizationId: id,
			},
		});

		if (!project) {
			throw new HTTPException(404, {
				message: "Project not found",
			});
		}

		const bindings = await db.query.projectQueueBinding.findMany({
			where: {
				projectId,
			},
			with: {
				queue: true,
			},
		});

		const projectQueues = bindings
			.filter((b) => b.queue !== null)
			.map((b) => ({
				id: b.queue!.id,
				name: b.queue!.name,
				maxAttempts: b.queue!.maxAttempts,
				visibilityTimeoutSeconds: b.queue!.visibilityTimeoutSeconds,
				createdAt: b.queue!.createdAt,
				updatedAt: b.queue!.updatedAt,
			}))
			.sort(
				(a, b) =>
					new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
			);

		return c.json({
			queues: projectQueues,
		});
	}

	const queues = await db.query.queue.findMany({
		where: {
			organizationId: id,
		},
		orderBy: (queue, { desc }) => [desc(queue.createdAt)],
	});

	return c.json({
		queues: queues.map((queue) => ({
			id: queue.id,
			name: queue.name,
			maxAttempts: queue.maxAttempts,
			visibilityTimeoutSeconds: queue.visibilityTimeoutSeconds,
			createdAt: queue.createdAt,
			updatedAt: queue.updatedAt,
		})),
	});
});

// ============================================================================
// Organization-level cron routes (aggregated across the org's projects)
// ============================================================================

const orgCronBindingSchema = z.object({
	id: z.string(),
	bindingName: z.string(),
	cronExpression: z.string(),
	deploymentHost: z.string().nullable(),
	projectId: z.string(),
	projectName: z.string(),
});

const orgCronExecutionSchema = z.object({
	id: z.string(),
	bindingName: z.string(),
	cronExpression: z.string(),
	status: z.string(),
	durationMs: z.number().nullable(),
	errorMessage: z.string().nullable(),
	scheduledTime: z.string(),
	triggeredAt: z.string(),
	completedAt: z.string().nullable(),
	createdAt: z.string(),
});

// Verify the user belongs to the organization and the cron binding lives in one
// of the organization's projects. Returns the binding together with its project.
async function verifyOrgCronBindingAccess(
	userId: string,
	organizationId: string,
	bindingId: string,
): Promise<{
	binding: typeof tables.projectCronBinding.$inferSelect;
	projectId: string;
}> {
	const userOrganization = await db.query.userOrganization.findFirst({
		where: {
			userId,
			organizationId,
		},
	});

	if (!userOrganization) {
		throw new HTTPException(403, {
			message: "You do not have access to this organization",
		});
	}

	const binding = await db.query.projectCronBinding.findFirst({
		where: {
			id: bindingId,
		},
	});

	if (!binding) {
		throw new HTTPException(404, {
			message: "Cron binding not found",
		});
	}

	const project = await db.query.project.findFirst({
		where: {
			id: binding.projectId,
			organizationId,
		},
	});

	if (!project || project.status === ProjectStatus.DELETED) {
		throw new HTTPException(404, {
			message: "Cron binding not found for this organization",
		});
	}

	return { binding, projectId: project.id };
}

const getOrganizationCronBindings = createRoute({
	method: "get",
	path: "/{id}/cron-bindings",
	request: {
		params: z.object({
			id: z.string(),
		}),
		query: z.object({
			projectId: z.string().optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						bindings: z.array(orgCronBindingSchema),
					}),
				},
			},
			description: "List of cron bindings for the organization",
		},
	},
});

organization.openapi(getOrganizationCronBindings, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { id } = c.req.param();
	const { projectId } = c.req.valid("query");

	const userOrganization = await db.query.userOrganization.findFirst({
		where: {
			userId: user.id,
			organizationId: id,
		},
	});

	if (!userOrganization) {
		throw new HTTPException(403, {
			message: "You do not have access to this organization",
		});
	}

	const projects = await db.query.project.findMany({
		where: {
			organizationId: id,
			...(projectId ? { id: projectId } : {}),
			status: { ne: ProjectStatus.DELETED },
		},
	});

	const projectNameById = new Map(projects.map((p) => [p.id, p.name]));
	const projectIds = projects.map((p) => p.id);

	if (projectIds.length === 0) {
		return c.json({ bindings: [] });
	}

	const bindings = await db.query.projectCronBinding.findMany({
		where: {
			projectId: { in: projectIds },
		},
		orderBy: (b, { asc }) => asc(b.bindingName),
	});

	return c.json({
		bindings: bindings.map((b) => ({
			id: b.id,
			bindingName: b.bindingName,
			cronExpression: b.cronExpression,
			deploymentHost: b.deploymentHost,
			projectId: b.projectId,
			projectName: projectNameById.get(b.projectId) ?? "unknown",
		})),
	});
});

const getOrganizationCronExecutions = createRoute({
	method: "get",
	path: "/{id}/crons/{bindingId}/executions",
	request: {
		params: z.object({
			id: z.string(),
			bindingId: z.string(),
		}),
		query: z.object({
			status: z.enum(["pending", "running", "completed", "failed"]).optional(),
			limit: z.string().optional(),
			offset: z.string().optional(),
			since: z
				.string()
				.regex(/^\d+(s|m|h|d)?$/)
				.optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						binding: orgCronBindingSchema,
						executions: z.array(orgCronExecutionSchema),
						hasMore: z.boolean(),
						limit: z.number(),
						offset: z.number(),
					}),
				},
			},
			description: "Cron executions for a binding in the organization",
		},
	},
});

organization.openapi(getOrganizationCronExecutions, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { id, bindingId } = c.req.param();
	const {
		status,
		limit: limitStr,
		offset: offsetStr,
		since,
	} = c.req.valid("query");

	const { binding, projectId } = await verifyOrgCronBindingAccess(
		user.id,
		id,
		bindingId,
	);

	const project = await db.query.project.findFirst({
		where: { id: projectId },
	});

	const parsedLimit = parseInt(limitStr ?? "", 10);
	const parsedOffset = parseInt(offsetStr ?? "", 10);
	const limit = Number.isFinite(parsedLimit)
		? Math.min(Math.max(1, parsedLimit), 100)
		: 50;
	const offset = Number.isFinite(parsedOffset) ? Math.max(0, parsedOffset) : 0;

	let sinceDate: Date | null = null;
	if (since) {
		const match = since.match(/^(\d+)(s|m|h|d)?$/);
		if (match) {
			const val = parseInt(match[1], 10);
			const unit = match[2] ?? "s";
			const multipliers: Record<string, number> = {
				s: 1000,
				m: 60_000,
				h: 3_600_000,
				d: 86_400_000,
			};
			sinceDate = new Date(Date.now() - val * (multipliers[unit] ?? 1000));
		}
	}

	const statusMap: Record<string, CronExecutionStatus> = {
		pending: CronExecutionStatus.PENDING,
		running: CronExecutionStatus.RUNNING,
		completed: CronExecutionStatus.COMPLETED,
		failed: CronExecutionStatus.FAILED,
	};

	const whereClause: {
		projectCronBindingId: string;
		status?: { eq: CronExecutionStatus };
		triggeredAt?: { gte: Date };
	} = {
		projectCronBindingId: bindingId,
	};

	if (status && statusMap[status]) {
		whereClause.status = { eq: statusMap[status] };
	}

	if (sinceDate) {
		whereClause.triggeredAt = { gte: sinceDate };
	}

	// Fetch one extra row to determine `hasMore` without a separate COUNT(*)
	// query — keeps the indexed range scan cheap on large tables.
	const rows = await db.query.cronExecution.findMany({
		where: whereClause,
		limit: limit + 1,
		offset,
		orderBy: (e, { desc }) => [desc(e.triggeredAt)],
	});

	const hasMore = rows.length > limit;
	const executions = hasMore ? rows.slice(0, limit) : rows;

	return c.json({
		binding: {
			id: binding.id,
			bindingName: binding.bindingName,
			cronExpression: binding.cronExpression,
			deploymentHost: binding.deploymentHost,
			projectId,
			projectName: project?.name ?? "unknown",
		},
		executions: executions.map((e) => ({
			id: e.id,
			bindingName: e.bindingName,
			cronExpression: e.cronExpression,
			status: e.status,
			durationMs: e.durationMs,
			errorMessage: e.errorMessage,
			scheduledTime: e.scheduledTime.toISOString(),
			triggeredAt: e.triggeredAt.toISOString(),
			completedAt: e.completedAt?.toISOString() ?? null,
			createdAt: e.createdAt.toISOString(),
		})),
		hasMore,
		limit,
		offset,
	});
});

const triggerOrganizationCron = createRoute({
	method: "post",
	path: "/{id}/crons/{bindingId}/trigger",
	request: {
		params: z.object({
			id: z.string(),
			bindingId: z.string(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						execution: orgCronExecutionSchema,
					}),
				},
			},
			description: "Cron execution triggered manually",
		},
	},
});

organization.openapi(triggerOrganizationCron, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { id, bindingId } = c.req.param();

	const { binding } = await verifyOrgCronBindingAccess(user.id, id, bindingId);
	await assertOrganizationMember(user.id, id);

	const execution = await triggerCronBinding(binding);

	return c.json({
		execution: {
			id: execution.id,
			bindingName: execution.bindingName,
			cronExpression: execution.cronExpression,
			status: execution.status,
			durationMs: execution.durationMs,
			errorMessage: execution.errorMessage,
			scheduledTime: execution.scheduledTime.toISOString(),
			triggeredAt: execution.triggeredAt.toISOString(),
			completedAt: execution.completedAt?.toISOString() ?? null,
			createdAt: execution.createdAt.toISOString(),
		},
	});
});

const getOrganizationQueueMetrics = createRoute({
	method: "get",
	path: "/{id}/queues/{queueId}/metrics",
	request: {
		params: z.object({
			id: z.string(),
			queueId: z.string(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						queueId: z.string(),
						queueName: z.string(),
						metrics: z.object({
							pending: z.number(),
							processing: z.number(),
							acknowledged: z.number(),
							failed: z.number(),
							deadLetter: z.number(),
							total: z.number(),
						}),
					}),
				},
			},
			description: "Queue metrics",
		},
	},
});

organization.openapi(getOrganizationQueueMetrics, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { id, queueId } = c.req.param();

	const userOrganization = await db.query.userOrganization.findFirst({
		where: {
			userId: user.id,
			organizationId: id,
		},
	});

	if (!userOrganization) {
		throw new HTTPException(403, {
			message: "You do not have access to this organization",
		});
	}

	const queue = await db.query.queue.findFirst({
		where: {
			id: queueId,
			organizationId: id,
		},
	});

	if (!queue) {
		throw new HTTPException(404, {
			message: "Queue not found",
		});
	}

	const allMessages = await db.query.queueMessage.findMany({
		where: {
			queueId,
		},
	});

	const metrics = {
		pending: 0,
		processing: 0,
		acknowledged: 0,
		failed: 0,
		deadLetter: 0,
		total: allMessages.length,
	};

	for (const msg of allMessages) {
		switch (msg.status) {
			case MessageStatus.PENDING:
				metrics.pending++;
				break;
			case MessageStatus.PROCESSING:
				metrics.processing++;
				break;
			case MessageStatus.ACKNOWLEDGED:
				metrics.acknowledged++;
				break;
			case MessageStatus.FAILED:
				metrics.failed++;
				break;
			case MessageStatus.DEAD_LETTER:
				metrics.deadLetter++;
				break;
		}
	}

	return c.json({
		queueId,
		queueName: queue.name,
		metrics,
	});
});

const getOrganizationQueueMessages = createRoute({
	method: "get",
	path: "/{id}/queues/{queueId}/messages",
	request: {
		params: z.object({
			id: z.string(),
			queueId: z.string(),
		}),
		query: z.object({
			status: z
				.enum([
					"pending",
					"processing",
					"acknowledged",
					"failed",
					"dead_letter",
				])
				.optional(),
			limit: z.string().optional(),
			offset: z.string().optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						messages: z.array(
							z.object({
								id: z.string(),
								status: z.string(),
								payload: z.any(),
								attempt: z.number(),
								lastError: z.string().nullable(),
								createdAt: z.string(),
								visibleAt: z.string(),
							}),
						),
						total: z.number(),
						limit: z.number(),
						offset: z.number(),
					}),
				},
			},
			description: "Queue messages",
		},
	},
});

organization.openapi(getOrganizationQueueMessages, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { id, queueId } = c.req.param();
	const { status, limit: limitStr, offset: offsetStr } = c.req.valid("query");

	const limit = Math.min(Math.max(1, parseInt(limitStr || "50", 10)), 100);
	const offset = Math.max(0, parseInt(offsetStr || "0", 10));

	const userOrganization = await db.query.userOrganization.findFirst({
		where: {
			userId: user.id,
			organizationId: id,
		},
	});

	if (!userOrganization) {
		throw new HTTPException(403, {
			message: "You do not have access to this organization",
		});
	}

	const queue = await db.query.queue.findFirst({
		where: {
			id: queueId,
			organizationId: id,
		},
	});

	if (!queue) {
		throw new HTTPException(404, {
			message: "Queue not found",
		});
	}

	const statusMap: Record<string, MessageStatus> = {
		pending: MessageStatus.PENDING,
		processing: MessageStatus.PROCESSING,
		acknowledged: MessageStatus.ACKNOWLEDGED,
		failed: MessageStatus.FAILED,
		dead_letter: MessageStatus.DEAD_LETTER,
	};

	const whereClause: { queueId: string; status?: { eq: MessageStatus } } = {
		queueId,
	};

	if (status && statusMap[status]) {
		whereClause.status = { eq: statusMap[status] };
	}

	const messages = await db.query.queueMessage.findMany({
		where: whereClause,
		limit,
		offset,
		orderBy: (queueMessage, { desc }) => [desc(queueMessage.createdAt)],
	});

	const allMessages = await db.query.queueMessage.findMany({
		where: whereClause,
	});

	return c.json({
		messages: messages.map((m) => ({
			id: m.id,
			status: m.status,
			payload: m.payload,
			attempt: m.attempt,
			lastError: m.lastError,
			createdAt: m.createdAt.toISOString(),
			visibleAt: m.visibleAt.toISOString(),
		})),
		total: allMessages.length,
		limit,
		offset,
	});
});

const workflowSchema = z.object({
	id: z.string(),
	name: z.string(),
	createdAt: z.coerce.date(),
	updatedAt: z.coerce.date(),
});

const getOrganizationWorkflows = createRoute({
	method: "get",
	path: "/{id}/workflows",
	request: {
		params: z.object({
			id: z.string(),
		}),
		query: z.object({
			projectId: z.string().optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						workflows: z.array(workflowSchema).openapi({}),
					}),
				},
			},
			description: "List of workflows for the organization",
		},
	},
});

organization.openapi(getOrganizationWorkflows, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const { id } = c.req.param();
	const { projectId } = c.req.query();

	const userOrganization = await db.query.userOrganization.findFirst({
		where: {
			userId: user.id,
			organizationId: id,
		},
	});

	if (!userOrganization) {
		throw new HTTPException(403, {
			message: "You do not have access to this organization",
		});
	}

	if (projectId) {
		const project = await db.query.project.findFirst({
			where: {
				id: projectId,
				organizationId: id,
			},
		});

		if (!project) {
			throw new HTTPException(404, {
				message: "Project not found",
			});
		}

		const bindings = await db.query.projectWorkflowBinding.findMany({
			where: {
				projectId,
			},
			with: {
				workflow: true,
			},
		});

		const projectWorkflows = bindings
			.filter((b) => b.workflow !== null)
			.map((b) => ({
				id: b.workflow!.id,
				name: b.workflow!.name,
				createdAt: b.workflow!.createdAt,
				updatedAt: b.workflow!.updatedAt,
			}))
			.sort(
				(a, b) =>
					new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
			);

		return c.json({
			workflows: projectWorkflows,
		});
	}

	const workflows = await db.query.workflow.findMany({
		where: {
			organizationId: id,
		},
		orderBy: (workflow, { desc }) => [desc(workflow.createdAt)],
	});

	return c.json({
		workflows: workflows.map((workflow) => ({
			id: workflow.id,
			name: workflow.name,
			createdAt: workflow.createdAt,
			updatedAt: workflow.updatedAt,
		})),
	});
});

const getOrganizationWorkflowExecutions = createRoute({
	method: "get",
	path: "/{id}/workflows/{workflowId}/executions",
	request: {
		params: z.object({
			id: z.string(),
			workflowId: z.string(),
		}),
		query: z.object({
			status: z
				.enum(["pending", "running", "completed", "failed", "cancelled"])
				.optional(),
			limit: z.string().optional(),
			offset: z.string().optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						executions: z.array(
							z.object({
								id: z.string(),
								workflowId: z.string(),
								workflowName: z.string(),
								sourceProjectId: z.string().nullable(),
								status: z.string(),
								startedAt: z.string().nullable(),
								completedAt: z.string().nullable(),
								durationMs: z.number().nullable(),
								stepsCount: z.number(),
								stepsCompleted: z.number(),
								errorMessage: z.string().nullable(),
								createdAt: z.string(),
							}),
						),
						total: z.number(),
						limit: z.number(),
						offset: z.number(),
					}),
				},
			},
			description: "Workflow executions",
		},
	},
});

organization.openapi(getOrganizationWorkflowExecutions, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { id, workflowId } = c.req.param();
	const { status, limit: limitStr, offset: offsetStr } = c.req.valid("query");

	const limit = Math.min(Math.max(1, parseInt(limitStr || "50", 10)), 100);
	const offset = Math.max(0, parseInt(offsetStr || "0", 10));

	const userOrganization = await db.query.userOrganization.findFirst({
		where: {
			userId: user.id,
			organizationId: id,
		},
	});

	if (!userOrganization) {
		throw new HTTPException(403, {
			message: "You do not have access to this organization",
		});
	}

	const workflow = await db.query.workflow.findFirst({
		where: {
			id: workflowId,
			organizationId: id,
		},
	});

	if (!workflow) {
		throw new HTTPException(404, {
			message: "Workflow not found",
		});
	}

	const statusMap: Record<string, WorkflowExecutionStatus> = {
		pending: WorkflowExecutionStatus.PENDING,
		running: WorkflowExecutionStatus.RUNNING,
		completed: WorkflowExecutionStatus.COMPLETED,
		failed: WorkflowExecutionStatus.FAILED,
		cancelled: WorkflowExecutionStatus.CANCELLED,
	};

	const whereClause: {
		workflowId: string;
		status?: { eq: WorkflowExecutionStatus };
	} = {
		workflowId,
	};

	if (status && statusMap[status]) {
		whereClause.status = { eq: statusMap[status] };
	}

	const executions = await db.query.workflowExecution.findMany({
		where: whereClause,
		with: {
			stepExecutions: true,
		},
		limit,
		offset,
		orderBy: (workflowExecution, { desc }) => [
			desc(workflowExecution.createdAt),
		],
	});

	const allExecutions = await db.query.workflowExecution.findMany({
		where: whereClause,
	});

	return c.json({
		executions: executions.map((e) => {
			const stepsCount = e.stepExecutions?.length || 0;
			const stepsCompleted =
				e.stepExecutions?.filter(
					(s) => s.status === WorkflowStepExecutionStatus.COMPLETED,
				).length || 0;

			let durationMs: number | null = null;
			if (e.startedAt && e.completedAt) {
				durationMs = e.completedAt.getTime() - e.startedAt.getTime();
			}

			return {
				id: e.id,
				workflowId: e.workflowId,
				workflowName: e.workflowName,
				sourceProjectId: e.sourceProjectId,
				status: e.status,
				startedAt: e.startedAt?.toISOString() || null,
				completedAt: e.completedAt?.toISOString() || null,
				durationMs,
				stepsCount,
				stepsCompleted,
				errorMessage: e.errorMessage,
				createdAt: e.createdAt.toISOString(),
			};
		}),
		total: allExecutions.length,
		limit,
		offset,
	});
});

const removeOrganizationMember = createRoute({
	method: "delete",
	path: "/{id}/members/{memberId}",
	request: {
		params: z.object({
			id: z.string(),
			memberId: z.string(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Member removed successfully",
		},
		409: lastOwnerResponse,
	},
});

organization.openapi(removeOrganizationMember, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const { id, memberId } = c.req.param();

	const userOrganization = await db.query.userOrganization.findFirst({
		where: {
			userId: {
				eq: user.id,
			},
			organizationId: {
				eq: id,
			},
		},
	});

	if (!userOrganization) {
		throw new HTTPException(403, {
			message: "You do not have access to this organization",
		});
	}

	const targetMember = await db.query.userOrganization.findFirst({
		where: {
			id: {
				eq: memberId,
			},
			organizationId: {
				eq: id,
			},
		},
	});

	if (!targetMember) {
		throw new HTTPException(404, {
			message: "Member not found",
		});
	}

	if (
		userOrganization.role !== OrganizationRole.OWNER &&
		userOrganization.role !== OrganizationRole.ADMIN
	) {
		throw new HTTPException(403, {
			message: "Only owners and admins can remove members",
		});
	}

	if (
		targetMember.role === OrganizationRole.OWNER &&
		userOrganization.role !== OrganizationRole.OWNER
	) {
		throw new HTTPException(403, {
			message: "Only owners can remove other owners",
		});
	}

	await keepingAnOwner(
		id,
		memberId,
		user.id,
		"Only owners can remove other owners",
		async (tx) => {
			await tx
				.delete(tables.userOrganization)
				.where(eq(tables.userOrganization.id, memberId));
		},
	);

	return c.json({
		message: "Member removed successfully",
	});
});

// ============================================================================
// Auth Binding Routes
// ============================================================================

const authProviderSchema = z.object({
	provider: z.nativeEnum(AuthProvider),
	enabled: z.boolean(),
	clientId: z.string(),
	hasClientSecret: z.boolean(),
	teamId: z.string().nullable(),
	keyId: z.string().nullable(),
	/** Requested in addition to the scopes identity needs. */
	scopes: z
		.array(z.string())
		.describe(
			"Configured additional scopes, excluding identity scopes. Provider access tokens are available only through the server SDK.",
		),
	/** Whether the provider accepts scopes beyond identity. */
	supportsCustomScopes: z.boolean(),
	/** Always requested, for reading the user's identity. */
	identityScopes: z.array(z.string()),
	audiences: z
		.array(z.string())
		.describe(
			"Client IDs accepted as the aud of a native ID token besides clientId, e.g. the iOS bundle ID for Apple.",
		),
	authorizedParties: z
		.array(z.string())
		.describe(
			"Google only: client IDs accepted as the azp of a native ID token, e.g. the iOS and Android client IDs.",
		),
	requireNonce: z
		.boolean()
		.describe("Refuse native ID tokens sent without a nonce."),
});

const authEmailTemplateSchema = z.object({
	subject: z
		.string()
		.max(AUTH_EMAIL_TEMPLATE_LIMITS.subject)
		.nullable()
		.optional(),
	heading: z
		.string()
		.max(AUTH_EMAIL_TEMPLATE_LIMITS.heading)
		.nullable()
		.optional(),
	body: z.string().max(AUTH_EMAIL_TEMPLATE_LIMITS.body).nullable().optional(),
	buttonLabel: z
		.string()
		.max(AUTH_EMAIL_TEMPLATE_LIMITS.buttonLabel)
		.nullable()
		.optional(),
});

const authEmailKindSchema = z.enum(AUTH_EMAIL_KINDS);

/** Overrides per auth email kind; plain text with {{placeholders}}. */
const authEmailTemplatesSchema = z
	.object(
		Object.fromEntries(
			AUTH_EMAIL_KINDS.map((kind) => [
				kind,
				authEmailTemplateSchema.optional(),
			]),
		) as Record<
			(typeof AUTH_EMAIL_KINDS)[number],
			z.ZodOptional<typeof authEmailTemplateSchema>
		>,
	)
	.strict();

const authBindingSchema = z.object({
	id: z.string(),
	projectId: z.string(),
	projectName: z.string(),
	projectUrl: z.string(),
	databaseId: z.string(),
	databaseName: z.string(),
	bindingName: z.string(),
	allowSignups: z.boolean(),
	requireName: z.boolean(),
	displayName: z
		.string()
		.nullable()
		.describe(
			"Name shown on the auth pages, in auth emails and in passkey prompts; null shows the project's name.",
		),
	allowPlusAddresses: z
		.boolean()
		.describe(
			"Let new accounts sign up with addresses like name+tag@example.com. Existing accounts can always sign in.",
		),
	blockDisposableEmails: z
		.boolean()
		.describe(
			"Refuse new accounts on Ploy's list of disposable and forwarding email domains, and on domains whose mail servers belong to a throwaway-inbox service. Existing accounts can always sign in.",
		),
	blockAbusiveIps: z
		.boolean()
		.describe(
			"Refuse sign-ups and first email verifications from IP addresses with an abusive reputation. Existing accounts can always sign in.",
		),
	blockedEmailDomains: z
		.array(z.string())
		.describe(
			"The project's own blocked sign-up domains; their subdomains are refused too. Existing accounts can always sign in.",
		),
	allowedSignupEmails: z
		.array(z.string())
		.describe(
			"Addresses (jane@example.com) and whole domains (@example.com) that skip every sign-up screening check, including the IP check when they verify their email.",
		),
	/** Previews share production users, sessions and database. */
	previewsEnabled: z.boolean(),
	passwordEnabled: z.boolean(),
	passkeyEnabled: z.boolean(),
	/** Email sign-in links; only work while the organization can send email. */
	magicLinkEnabled: z.boolean(),
	/** 6-digit email sign-in codes; only work while the org can send email. */
	emailCodeEnabled: z.boolean(),
	sessionExpiry: z
		.number()
		.describe("Idle session lifetime in seconds (300 to 7776000)."),
	/** Seconds after which a used session is extended; 0 never extends. */
	sessionUpdateAge: z
		.number()
		.describe(
			"Refresh interval in seconds; positive values must be shorter than the idle lifetime. Ploy uses 0 to disable renewal.",
		),
	/** Optional lower cap; every signing token still expires within 400 days. */
	sessionMaxLifetime: z
		.number()
		.nullable()
		.describe(
			"Lower session age cap in seconds, at least the idle lifetime; null keeps the 400-day signing-token ceiling. Existing token expiries cannot increase.",
		),
	/** Seconds `/me` may answer from a signed cookie; 0 disables it. */
	sessionCookieCacheMaxAge: z
		.number()
		.describe(
			"Seconds /me may answer without checking the database (0 to 600). Revocation may be delayed by this duration; 0 disables the cache.",
		),
	accessTokenTtl: z
		.number()
		.describe(
			"Seconds a native access token is valid before it must be refreshed (300 to 86400). Native sessions otherwise follow the session lifetime and maximum age.",
		),
	/** Parent domain the session cookie is shared across; null is host-only. */
	cookieDomain: z.string().nullable(),
	/** Verified custom domains of the project and their parents. */
	cookieDomainOptions: z.array(z.string()),
	requireEmailVerification: z.boolean(),
	/** Sign in from the email verification link only in the sign-up browser. */
	verificationLinkSameBrowser: z.boolean(),
	/** Call the deployment's `auth` hooks on sign-up, sign-in and other events. */
	hooksEnabled: z.boolean(),
	signInRecordsEnabled: z
		.boolean()
		.describe(
			"Keep a record of every user's sign-ins (time, IP address, browser, method, result) in the project's auth database for 90 days. Organization owners and admins can read them; other members can query time, method and result in the auth database, but not the IP address or browser.",
		),
	/** Sending domain for auth emails; null uses the org's ploy.email domain. */
	emailDomainId: z.string().nullable(),
	emailFromLocalPart: z.string(),
	emailFromName: z.string().nullable(),
	emailTemplates: authEmailTemplatesSchema.nullable(),
	providers: z.array(authProviderSchema),
	createdAt: z.coerce.date(),
	updatedAt: z.coerce.date(),
});

type AuthBindingRow = typeof tables.projectAuthBinding.$inferSelect & {
	providers: (typeof tables.projectAuthProvider.$inferSelect)[];
};

function serializeAuthBinding(
	binding: AuthBindingRow,
	project: { name: string; deploymentUrl: string },
	databaseName: string,
	cookieDomainOptions: string[],
): z.infer<typeof authBindingSchema> {
	return {
		id: binding.id,
		projectId: binding.projectId,
		projectName: project.name,
		projectUrl: buildProjectUrls(project.deploymentUrl, []).production,
		databaseId: binding.databaseId,
		databaseName,
		bindingName: binding.bindingName,
		allowSignups: binding.allowSignups,
		requireName: binding.requireName,
		displayName: binding.displayName,
		allowPlusAddresses: binding.allowPlusAddresses,
		blockDisposableEmails: binding.blockDisposableEmails,
		blockAbusiveIps: binding.blockAbusiveIps,
		blockedEmailDomains: binding.blockedEmailDomains,
		allowedSignupEmails: binding.allowedSignupEmails,
		previewsEnabled: binding.previewsEnabled,
		passwordEnabled: binding.passwordEnabled,
		passkeyEnabled: binding.passkeyEnabled,
		magicLinkEnabled: binding.magicLinkEnabled,
		emailCodeEnabled: binding.emailCodeEnabled,
		sessionExpiry: binding.sessionExpiry,
		sessionUpdateAge: authSessionUpdateAge(binding),
		sessionMaxLifetime: binding.sessionMaxLifetime,
		sessionCookieCacheMaxAge: binding.sessionCookieCacheMaxAge,
		accessTokenTtl: binding.accessTokenExpiry,
		cookieDomain: binding.cookieDomain,
		cookieDomainOptions,
		requireEmailVerification: binding.requireEmailVerification,
		verificationLinkSameBrowser: binding.verificationLinkSameBrowser,
		hooksEnabled: binding.hooksEnabled,
		signInRecordsEnabled: binding.signInRecordsSince !== null,
		emailDomainId: binding.emailDomainId,
		emailFromLocalPart: binding.emailFromLocalPart,
		emailFromName: binding.emailFromName,
		emailTemplates: normalizeAuthEmailTemplates(binding.emailTemplates),
		providers: Object.values(AuthProvider).map((provider) => {
			const row = binding.providers.find((p) => p.provider === provider);
			return {
				provider,
				enabled: row?.enabled ?? false,
				clientId: row?.clientId ?? "",
				hasClientSecret: Boolean(row?.clientSecret),
				teamId: row?.teamId ?? null,
				keyId: row?.keyId ?? null,
				scopes: row?.scopes ?? [],
				supportsCustomScopes: supportsCustomAuthScopes(provider),
				identityScopes: [...AUTH_PROVIDER_IDENTITY_SCOPES[provider]],
				audiences: row?.audiences ?? [],
				authorizedParties: row?.authorizedParties ?? [],
				requireNonce: row?.requireNonce ?? false,
			};
		}),
		createdAt: binding.createdAt,
		updatedAt: binding.updatedAt,
	};
}

const getOrganizationAuthBindings = createRoute({
	method: "get",
	path: "/{id}/auth-bindings",
	request: {
		params: z.object({
			id: z.string(),
		}),
		query: z.object({
			projectId: z.string().optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						authBindings: z.array(authBindingSchema).openapi({}),
					}),
				},
			},
			description: "List of auth bindings for the organization",
		},
	},
});

organization.openapi(getOrganizationAuthBindings, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const { id } = c.req.param();
	const { projectId } = c.req.query();

	const userOrganization = await db.query.userOrganization.findFirst({
		where: {
			userId: user.id,
			organizationId: id,
		},
	});

	if (!userOrganization) {
		throw new HTTPException(403, {
			message: "You do not have access to this organization",
		});
	}

	const projects = await db.query.project.findMany({
		where: projectId
			? {
					id: projectId,
					organizationId: id,
					status: { ne: ProjectStatus.DELETED },
				}
			: {
					organizationId: id,
					status: { ne: ProjectStatus.DELETED },
				},
	});

	const projectIds = projects.map((p) => p.id);
	const projectMap = new Map(projects.map((p) => [p.id, p]));

	if (projectIds.length === 0) {
		return c.json({ authBindings: [] });
	}

	const authBindings = await db.query.projectAuthBinding.findMany({
		where: {
			projectId: {
				in: projectIds,
			},
		},
		with: {
			database: true,
			providers: true,
		},
	});

	const cookieDomainOptions = await projectCookieDomainOptions(
		authBindings.map((b) => b.projectId),
	);

	return c.json({
		authBindings: authBindings.flatMap((b) => {
			const project = projectMap.get(b.projectId);
			return project
				? [
						serializeAuthBinding(
							b,
							project,
							b.database?.name ?? "Unknown",
							cookieDomainOptions.get(b.projectId) ?? [],
						),
					]
				: [];
		}),
	});
});

const authProviderUpdateSchema = z.object({
	enabled: z.boolean().optional(),
	clientId: z.string().trim().min(1).max(512).optional(),
	// Write-only. For Apple this is the Sign in with Apple private key (.p8).
	clientSecret: z.string().trim().min(1).max(8192).optional(),
	teamId: z.string().trim().max(64).nullable().optional(),
	keyId: z.string().trim().max(64).nullable().optional(),
	/** Replaces the extra scopes; identity scopes are always requested. */
	scopes: z
		.array(
			z
				.string()
				.trim()
				.max(AUTH_SCOPE_LIMITS.length)
				.refine(
					isValidAuthScope,
					"Use scope names without spaces, commas, quotes or backslashes",
				),
		)
		.max(AUTH_SCOPE_LIMITS.count)
		.describe(
			"Replaces additional OAuth scopes for Google or GitHub; [] clears them. Identity scopes are always requested. Apple only accepts []. Each scope must be an RFC 6749 token without commas, quotes, backslashes or whitespace. Existing grants are not revoked.",
		)
		.optional(),
	audiences: z
		.array(z.string().trim().min(1).max(512))
		.max(20)
		.describe(
			"Replaces the client IDs accepted as a native ID token's aud besides clientId. For Apple, the app's bundle ID.",
		)
		.optional(),
	authorizedParties: z
		.array(z.string().trim().min(1).max(512))
		.max(20)
		.describe(
			"Google only: replaces the client IDs accepted as a native ID token's azp. Empty skips the azp requirement.",
		)
		.optional(),
	requireNonce: z
		.boolean()
		.describe("Refuse native ID tokens sent without a nonce.")
		.optional(),
});

/** The extra scopes to store: deduplicated, without the identity scopes. */
function customAuthScopes(provider: AuthProvider, scopes: string[]): string[] {
	if (scopes.length > 0 && !supportsCustomAuthScopes(provider)) {
		throw new HTTPException(400, {
			message: `${provider} sign-in does not support custom scopes`,
		});
	}
	const identity: readonly string[] = AUTH_PROVIDER_IDENTITY_SCOPES[provider];
	return [...new Set(scopes)].filter((scope) => !identity.includes(scope));
}

const updateAuthBindingSettingsSchema = z.object({
	allowSignups: z.boolean().optional(),
	requireName: z.boolean().optional(),
	displayName: z
		.string()
		.nullable()
		.describe(
			`Plain name of 1 to ${AUTH_DISPLAY_NAME_MAX_LENGTH} characters on one line, without markup, placeholders or anything that looks like a link. null or "" clears it.`,
		)
		.optional(),
	allowPlusAddresses: z.boolean().optional(),
	blockDisposableEmails: z.boolean().optional(),
	blockAbusiveIps: z.boolean().optional(),
	blockedEmailDomains: z
		.array(z.string().max(AUTH_BLOCKED_EMAIL_DOMAIN_LIMITS.length + 2))
		.max(AUTH_BLOCKED_EMAIL_DOMAIN_LIMITS.projectCount)
		.describe(
			'Replaces the project\'s blocked sign-up domains, e.g. ["example.com"]; their subdomains are refused too. [] clears the list.',
		)
		.optional(),
	allowedSignupEmails: z
		.array(z.string().max(AUTH_ALLOWED_SIGNUP_EMAIL_LIMITS.length + 2))
		.max(AUTH_ALLOWED_SIGNUP_EMAIL_LIMITS.count)
		.describe(
			'Replaces the addresses and @domains that skip sign-up screening, e.g. ["jane@example.com", "@corp.example"]. [] clears the list.',
		)
		.optional(),
	previewsEnabled: z.boolean().optional(),
	passwordEnabled: z.boolean().optional(),
	passkeyEnabled: z.boolean().optional(),
	magicLinkEnabled: z.boolean().optional(),
	emailCodeEnabled: z.boolean().optional(),
	sessionExpiry: authBindingSchema.shape.sessionExpiry
		.int()
		.min(AUTH_SESSION_LIMITS.expiry.min)
		.max(AUTH_SESSION_LIMITS.expiry.max)
		.optional(),
	/** Positive values must be shorter than the idle lifetime; 0 disables renewal. */
	sessionUpdateAge: authBindingSchema.shape.sessionUpdateAge
		.int()
		.min(AUTH_SESSION_LIMITS.updateAge.min)
		.max(AUTH_SESSION_LIMITS.updateAge.max)
		.optional(),
	/** Null removes the optional lower cap, not the 400-day signing-token ceiling. */
	sessionMaxLifetime: z
		.number()
		.int()
		.min(AUTH_SESSION_LIMITS.maxLifetime.min)
		.max(AUTH_SESSION_LIMITS.maxLifetime.max)
		.nullable()
		.describe(
			"Lower age cap in seconds (3600 to 34560000), at least the idle lifetime; null keeps the 400-day token ceiling. Does not shorten an already stored expiry.",
		)
		.optional(),
	/** 0 disables the session cookie cache. */
	sessionCookieCacheMaxAge: authBindingSchema.shape.sessionCookieCacheMaxAge
		.int()
		.min(AUTH_SESSION_LIMITS.cookieCacheMaxAge.min)
		.max(AUTH_SESSION_LIMITS.cookieCacheMaxAge.max)
		.optional(),
	accessTokenTtl: authBindingSchema.shape.accessTokenTtl
		.int()
		.min(AUTH_SESSION_LIMITS.accessTokenTtl.min)
		.max(AUTH_SESSION_LIMITS.accessTokenTtl.max)
		.optional(),
	/** Share the session across this domain's subdomains; null is host-only. */
	cookieDomain: z.string().trim().max(253).nullable().optional(),
	requireEmailVerification: z.boolean().optional(),
	verificationLinkSameBrowser: z.boolean().optional(),
	hooksEnabled: z.boolean().optional(),
	signInRecordsEnabled: z
		.boolean()
		.describe(
			'Turning this off deletes the project\'s sign-in records and needs signInRecordsConfirmation: "DELETE".',
		)
		.optional(),
	signInRecordsConfirmation: z.literal("DELETE").optional(),
	emailDomainId: z.string().min(1).nullable().optional(),
	emailFromLocalPart: z
		.string()
		.trim()
		.min(1)
		.max(64)
		.regex(
			/^[A-Za-z0-9](?:[A-Za-z0-9._+-]*[A-Za-z0-9])?$/,
			"Use letters, digits, dots, hyphens, underscores or plus signs",
		)
		.refine((value) => !value.includes(".."), "Dots must not repeat")
		.optional(),
	emailFromName: z
		.string()
		.trim()
		.max(100)
		.refine((value) => !/[\r\n]/.test(value), "Must be a single line")
		.nullable()
		.optional(),
	/** Replaces all overrides; null or {} restores the default emails. */
	emailTemplates: authEmailTemplatesSchema.nullable().optional(),
	providers: z
		.object({
			google: authProviderUpdateSchema.optional(),
			apple: authProviderUpdateSchema.optional(),
			github: authProviderUpdateSchema.optional(),
		})
		.optional(),
});

const updateOrganizationAuthBinding = createRoute({
	method: "patch",
	path: "/{id}/auth-bindings/{authBindingId}",
	request: {
		params: z.object({
			id: z.string(),
			authBindingId: z.string(),
		}),
		body: {
			content: {
				"application/json": {
					schema: updateAuthBindingSettingsSchema,
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
						authBinding: authBindingSchema.openapi({}),
					}),
				},
			},
			description: "Auth binding updated successfully",
		},
		400: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Invalid auth settings",
		},
		403: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Access denied",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Auth binding not found",
		},
	},
});

organization.openapi(updateOrganizationAuthBinding, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const { id, authBindingId } = c.req.param();
	const {
		providers: providerUpdates,
		emailTemplates,
		accessTokenTtl,
		signInRecordsEnabled,
		signInRecordsConfirmation,
		...settings
	} = c.req.valid("json");

	const userOrganization = await db.query.userOrganization.findFirst({
		where: {
			userId: user.id,
			organizationId: id,
		},
	});

	if (!userOrganization) {
		throw new HTTPException(403, {
			message: "You do not have access to this organization",
		});
	}

	const authBinding = await db.query.projectAuthBinding.findFirst({
		where: {
			id: authBindingId,
		},
		with: {
			database: true,
			providers: true,
		},
	});

	if (!authBinding) {
		throw new HTTPException(404, {
			message: "Auth binding not found",
		});
	}

	const project = await db.query.project.findFirst({
		where: {
			id: authBinding.projectId,
			organizationId: id,
			status: { ne: ProjectStatus.DELETED },
		},
	});

	if (!project) {
		throw new HTTPException(404, {
			message: "Auth binding not found in this organization",
		});
	}

	// Sign-in methods and provider credentials are security settings.
	if (!canManageOrganization(userOrganization.role)) {
		throw new HTTPException(403, {
			message: "Only owners and admins can update auth settings",
		});
	}

	const providerWrites: {
		existingId: string | null;
		values: Omit<
			typeof tables.projectAuthProvider.$inferInsert,
			"id" | "createdAt" | "updatedAt"
		>;
	}[] = [];
	for (const provider of Object.values(AuthProvider)) {
		const update = providerUpdates?.[provider];
		if (!update) {
			continue;
		}
		const existing = authBinding.providers.find((p) => p.provider === provider);
		const merged = {
			authBindingId,
			provider,
			enabled: update.enabled ?? existing?.enabled ?? false,
			clientId: update.clientId ?? existing?.clientId ?? "",
			clientSecret: update.clientSecret ?? existing?.clientSecret ?? "",
			teamId:
				update.teamId === undefined
					? (existing?.teamId ?? null)
					: update.teamId || null,
			keyId:
				update.keyId === undefined
					? (existing?.keyId ?? null)
					: update.keyId || null,
			scopes:
				update.scopes === undefined
					? (existing?.scopes ?? [])
					: customAuthScopes(provider, update.scopes),
			audiences: [...new Set(update.audiences ?? existing?.audiences ?? [])],
			authorizedParties: [
				...new Set(
					update.authorizedParties ?? existing?.authorizedParties ?? [],
				),
			],
			requireNonce: update.requireNonce ?? existing?.requireNonce ?? false,
		};
		if (
			provider !== AuthProvider.GOOGLE &&
			merged.authorizedParties.length > 0
		) {
			throw new HTTPException(400, {
				message: "Authorized parties only apply to Google sign-in",
			});
		}
		if (merged.enabled) {
			const missing = [
				!merged.clientId &&
					(provider === AuthProvider.APPLE ? "Services ID" : "client ID"),
				!merged.clientSecret &&
					(provider === AuthProvider.APPLE ? "private key" : "client secret"),
				provider === AuthProvider.APPLE && !merged.teamId && "team ID",
				provider === AuthProvider.APPLE && !merged.keyId && "key ID",
			].filter(Boolean);
			if (missing.length > 0) {
				throw new HTTPException(400, {
					message: `Enabling ${provider} sign-in requires: ${missing.join(", ")}`,
				});
			}
		}
		if (!existing && (!merged.clientId || !merged.clientSecret)) {
			continue;
		}
		providerWrites.push({ existingId: existing?.id ?? null, values: merged });
	}

	const providerEnabled = (provider: AuthProvider) =>
		providerWrites.find((w) => w.values.provider === provider)?.values
			.enabled ??
		authBinding.providers.find((p) => p.provider === provider)?.enabled ??
		false;
	const hasSignInMethod =
		(settings.passwordEnabled ?? authBinding.passwordEnabled) ||
		(settings.passkeyEnabled ?? authBinding.passkeyEnabled) ||
		(settings.magicLinkEnabled ?? authBinding.magicLinkEnabled) ||
		(settings.emailCodeEnabled ?? authBinding.emailCodeEnabled) ||
		Object.values(AuthProvider).some(providerEnabled);
	if (!hasSignInMethod) {
		throw new HTTPException(400, {
			message: "Enable at least one sign-in method",
		});
	}
	if (settings.sessionUpdateAge === undefined) {
		settings.sessionUpdateAge = authSessionUpdateAge({
			sessionExpiry: settings.sessionExpiry ?? authBinding.sessionExpiry,
			sessionUpdateAge: authBinding.sessionUpdateAge,
		});
	}
	const sessionError = authSessionSettingsError({
		sessionExpiry: settings.sessionExpiry ?? authBinding.sessionExpiry,
		sessionUpdateAge: settings.sessionUpdateAge ?? authBinding.sessionUpdateAge,
		sessionMaxLifetime:
			settings.sessionMaxLifetime === undefined
				? authBinding.sessionMaxLifetime
				: settings.sessionMaxLifetime,
	});
	if (sessionError) {
		throw new HTTPException(400, { message: sessionError });
	}

	if (settings.emailDomainId) {
		const emailDomain = await db.query.emailDomain.findFirst({
			where: {
				id: settings.emailDomainId,
				organizationId: id,
				status: EmailDomainStatus.VERIFIED,
			},
			columns: { id: true },
		});
		if (!emailDomain) {
			throw new HTTPException(400, {
				message: "Choose a verified sending domain of this organization",
			});
		}
	}
	if (settings.emailFromName === "") {
		settings.emailFromName = null;
	}
	if (settings.displayName !== undefined) {
		const result = normalizeAuthDisplayName(settings.displayName);
		if (!result.ok) {
			throw new HTTPException(400, { message: result.error });
		}
		settings.displayName = result.name;
	}
	if (settings.blockedEmailDomains !== undefined) {
		const domains = new Set<string>();
		for (const value of settings.blockedEmailDomains) {
			const result = normalizeBlockedEmailDomain(value);
			if (!result.ok) {
				throw new HTTPException(400, { message: result.error });
			}
			domains.add(result.domain);
		}
		settings.blockedEmailDomains = [...domains].sort();
	}
	if (settings.allowedSignupEmails !== undefined) {
		const entries = new Set<string>();
		for (const value of settings.allowedSignupEmails) {
			const result = normalizeAllowedSignupEmail(value);
			if (!result.ok) {
				throw new HTTPException(400, { message: result.error });
			}
			entries.add(result.entry);
		}
		settings.allowedSignupEmails = [...entries].sort();
	}
	if (settings.cookieDomain !== undefined) {
		settings.cookieDomain = settings.cookieDomain
			? normalizeCookieDomain(settings.cookieDomain)
			: null;
		const cookieDomainError =
			settings.cookieDomain &&
			(await projectCookieDomainError({
				domain: settings.cookieDomain,
				projectId: project.id,
				organizationId: id,
			}));
		if (cookieDomainError) {
			throw new HTTPException(400, { message: cookieDomainError });
		}
	}

	const signInRecordsChanged =
		signInRecordsEnabled !== undefined &&
		signInRecordsEnabled !== (authBinding.signInRecordsSince !== null);
	if (
		signInRecordsChanged &&
		!signInRecordsEnabled &&
		signInRecordsConfirmation !== "DELETE"
	) {
		throw new HTTPException(400, {
			message:
				'Turning off sign-in records deletes them; confirm with signInRecordsConfirmation: "DELETE"',
		});
	}

	const bindingUpdate: Partial<typeof tables.projectAuthBinding.$inferInsert> =
		{
			...settings,
			...(signInRecordsChanged
				? {
						signInRecordsSince: signInRecordsEnabled ? new Date() : null,
					}
				: {}),
			...(accessTokenTtl === undefined
				? {}
				: { accessTokenExpiry: accessTokenTtl }),
			...(emailTemplates === undefined
				? {}
				: { emailTemplates: normalizeAuthEmailTemplates(emailTemplates) }),
		};

	await db.transaction(async (tx) => {
		if (Object.keys(bindingUpdate).length > 0) {
			await tx
				.update(tables.projectAuthBinding)
				.set(bindingUpdate)
				.where(eq(tables.projectAuthBinding.id, authBindingId));
		}
		if (signInRecordsChanged) {
			// Leaves sign-ins under way a minute to finish writing.
			const nextCleanupAt = new Date(Date.now() + 60_000);
			await tx
				.insert(tables.authSignInRecordStore)
				.values({
					projectId: project.id,
					databaseId: authBinding.databaseId,
					nextCleanupAt,
				})
				.onConflictDoUpdate({
					target: [
						tables.authSignInRecordStore.projectId,
						tables.authSignInRecordStore.databaseId,
					],
					set: { nextCleanupAt },
				});
		}
		for (const write of providerWrites) {
			if (write.existingId) {
				await tx
					.update(tables.projectAuthProvider)
					.set(write.values)
					.where(eq(tables.projectAuthProvider.id, write.existingId));
			} else {
				await tx.insert(tables.projectAuthProvider).values(write.values);
			}
		}
	});

	const updated = await db.query.projectAuthBinding.findFirst({
		where: { id: authBindingId },
		with: { providers: true },
	});
	if (!updated) {
		throw new HTTPException(404, {
			message: "Auth binding not found",
		});
	}

	return c.json(
		{
			message: "Auth binding updated successfully",
			authBinding: serializeAuthBinding(
				updated,
				project,
				authBinding.database?.name ?? "Unknown",
				(await projectCookieDomainOptions([project.id])).get(project.id) ?? [],
			),
		},
		200,
	);
});

const previewOrganizationAuthEmail = createRoute({
	method: "post",
	path: "/{id}/auth-bindings/{authBindingId}/email-preview",
	request: {
		params: z.object({
			id: z.string(),
			authBindingId: z.string(),
		}),
		body: {
			content: {
				"application/json": {
					schema: z.object({
						kind: authEmailKindSchema,
						/** Unsaved overrides to preview; omitted shows the default email. */
						template: authEmailTemplateSchema.nullable().optional(),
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
						subject: z.string(),
						html: z.string(),
						text: z.string(),
					}),
				},
			},
			description: "Rendered sample of the auth email",
		},
		403: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Access denied",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Auth binding not found",
		},
	},
});

organization.openapi(previewOrganizationAuthEmail, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const { id, authBindingId } = c.req.param();
	const { kind, template } = c.req.valid("json");

	const userOrganization = await db.query.userOrganization.findFirst({
		where: {
			userId: user.id,
			organizationId: id,
		},
	});
	if (!userOrganization) {
		throw new HTTPException(403, {
			message: "You do not have access to this organization",
		});
	}

	const authBinding = await db.query.projectAuthBinding.findFirst({
		where: {
			id: authBindingId,
		},
		columns: { projectId: true, magicLinkEnabled: true, displayName: true },
	});
	const project = authBinding
		? await db.query.project.findFirst({
				where: {
					id: authBinding.projectId,
					organizationId: id,
					status: { ne: ProjectStatus.DELETED },
				},
				columns: { name: true },
			})
		: undefined;
	if (!authBinding || !project) {
		throw new HTTPException(404, {
			message: "Auth binding not found",
		});
	}

	const message = previewAuthEmail(kind, {
		appName: authAppName(authBinding.displayName, project.name),
		template: normalizeAuthEmailTemplates({ [kind]: template })?.[kind],
		withLink: authBinding.magicLinkEnabled,
	});
	return c.json(
		{ subject: message.subject, html: message.html, text: message.text },
		200,
	);
});

organization.route("/", organizationAuthImport);
organization.route("/", organizationAuthUsers);
organization.route("/", organizationAuthProviderImport);

export default organization;

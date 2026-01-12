import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import {
	db,
	eq,
	OrganizationRole,
	OrganizationStatus,
	ProjectStatus,
	tables,
} from "@meetploy/db";

import type { ServerTypes } from "@/vars.js";

export const organization = new OpenAPIHono<ServerTypes>();

// Define schemas directly with Zod instead of using createSelectSchema
const organizationSchema = z.object({
	id: z.string(),
	createdAt: z.date(),
	updatedAt: z.date(),
	name: z.string(),
	status: z.enum(["active", "inactive", "deleted"]),
	plan: z.enum(["free", "pro"]),
	credits: z.string(),
	assignedNs1: z.string().nullable(),
	assignedNs2: z.string().nullable(),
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
			]),
			url: z.string(),
			createdAt: z.date(),
		})
		.nullable()
		.optional(),
	defaultBranchCustomDomain: z.string().nullable().optional(),
});

const createOrganizationSchema = z.object({
	name: z.string().min(1).max(255),
});

const updateOrganizationSchema = z.object({
	name: z.string().min(1).max(255).optional(),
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
			assignedNs1: userOrganization.organization.assignedNs1,
			assignedNs2: userOrganization.organization.assignedNs2,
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
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						projects: z.array(projectSchema).openapi({}),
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

	const projects = await db.query.project.findMany({
		where: {
			organizationId: {
				eq: id,
			},
			status: {
				ne: ProjectStatus.DELETED,
			},
		},
		with: {
			repository: true,
		},
	});

	const projectsWithDeployments = await Promise.all(
		projects.map(async (project) => {
			if (!project.repositoryId || !project.repository) {
				return project;
			}

			const latestDeployment = await db.query.deployment.findFirst({
				where: {
					projectId: {
						eq: project.id,
					},
					branch: {
						eq: project.repository.defaultBranch,
					},
				},
				orderBy: (deployment, { desc }) => [desc(deployment.createdAt)],
				columns: {
					id: true,
					status: true,
					url: true,
					createdAt: true,
				},
			});

			const defaultBranchCustomDomain = await db.query.customDomain.findFirst({
				where: {
					projectId: {
						eq: project.id,
					},
					branch: {
						eq: project.repository.defaultBranch,
					},
					verified: {
						eq: true,
					},
				},
				columns: {
					domain: true,
				},
			});

			return {
				...project,
				latestDeployment: latestDeployment || null,
				defaultBranchCustomDomain: defaultBranchCustomDomain?.domain || null,
			};
		}),
	);

	return c.json({
		projects: projectsWithDeployments,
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
	const activeOrganizations = userOrganizations
		.filter((uo) => uo.organization?.status !== OrganizationStatus.DELETED)
		.map((uo) => uo.organization!);

	const orgsLimit = 3;

	// If user only has free plan, they can have only 1 organization
	if (activeOrganizations.length >= orgsLimit) {
		throw new HTTPException(403, {
			message: `You have reached the limit of ${orgsLimit} organizations. Please reach out to support to increase this limit.`,
		});
	}

	const [newOrganization] = await db
		.insert(tables.organization)
		.values({
			name,
		})
		.returning();

	await db.insert(tables.userOrganization).values({
		userId: user.id,
		organizationId: newOrganization.id,
		role: OrganizationRole.OWNER,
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
	const { name } = c.req.valid("json");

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

	const updateData: any = {};
	if (name !== undefined) {
		updateData.name = name;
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

	await db
		.update(tables.userOrganization)
		.set({ role })
		.where(eq(tables.userOrganization.id, memberId));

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

	await db
		.delete(tables.userOrganization)
		.where(eq(tables.userOrganization.id, memberId));

	return c.json({
		message: "Member removed successfully",
	});
});

export default organization;

import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { db, eq, tables } from "@doku/db";

import type { ServerTypes } from "@/vars.js";

export const projects = new OpenAPIHono<ServerTypes>();

// Define schema directly with Zod instead of using createSelectSchema
const projectSchema = z.object({
	id: z.string(),
	createdAt: z.date(),
	updatedAt: z.date(),
	name: z.string(),
	organizationId: z.string(),
	repositoryId: z.string().nullable(),
	description: z.string().nullable(),
	visibility: z.enum(["public", "private"]),
	status: z.enum(["active", "inactive", "deleted"]).nullable(),
});

const createProjectSchema = z.object({
	name: z.string().min(1).max(255),
	organizationId: z.string().min(1),
	repositoryId: z.string().optional(),
	description: z.string().optional(),
	visibility: z.enum(["public", "private"]).optional(),
});

const createDocumentationProjectSchema = z.object({
	name: z.string().min(1).max(255),
	organizationId: z.string().min(1),
	repositoryId: z.string().min(1),
	description: z.string().optional(),
	visibility: z.enum(["public", "private"]).optional(),
});

const updateProjectSchema = z.object({
	name: z.string().min(1).max(255).optional(),
	description: z.string().optional(),
	visibility: z.enum(["public", "private"]).optional(),
});

const getProject = createRoute({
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
						project: projectSchema.openapi({}),
					}),
				},
			},
			description: "Project retrieved successfully.",
		},
	},
});

const updateProject = createRoute({
	method: "patch",
	path: "/{id}",
	request: {
		params: z.object({
			id: z.string(),
		}),
		body: {
			content: {
				"application/json": {
					schema: updateProjectSchema,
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
						project: projectSchema.openapi({}),
					}),
				},
			},
			description: "Project settings updated successfully.",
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
			description: "Project not found.",
		},
	},
});

projects.openapi(getProject, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const { id } = c.req.param();

	const userOrgs = await db.query.userOrganization.findMany({
		where: {
			userId: {
				eq: user.id,
			},
		},
		with: {
			organization: true,
		},
	});

	const orgIds = userOrgs.map((uo) => uo.organization!.id);

	const project = await db.query.project.findFirst({
		where: {
			id: {
				eq: id,
			},
			organizationId: {
				in: orgIds,
			},
		},
	});

	if (!project || project.status === "deleted") {
		throw new HTTPException(404, {
			message: "Project not found",
		});
	}

	return c.json({
		project,
	});
});

projects.openapi(updateProject, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const { id } = c.req.param();
	const { name, description, visibility } = c.req.valid("json");

	const userOrgs = await db.query.userOrganization.findMany({
		where: {
			userId: {
				eq: user.id,
			},
		},
		with: {
			organization: true,
		},
	});

	const orgIds = userOrgs.map((uo) => uo.organization!.id);

	const project = await db.query.project.findFirst({
		where: {
			id: {
				eq: id,
			},
			organizationId: {
				in: orgIds,
			},
		},
	});

	if (!project || project.status === "deleted") {
		throw new HTTPException(404, {
			message: "Project not found",
		});
	}

	const updateData: any = {};

	if (name !== undefined) {
		updateData.name = name;
	}

	if (description !== undefined) {
		updateData.description = description;
	}

	if (visibility !== undefined) {
		updateData.visibility = visibility;
	}

	const [updatedProject] = await db
		.update(tables.project)
		.set(updateData)
		.where(eq(tables.project.id, id))
		.returning();

	return c.json({
		message: "Project settings updated successfully",
		project: updatedProject,
	});
});

const createProject = createRoute({
	method: "post",
	path: "/",
	request: {
		body: {
			content: {
				"application/json": {
					schema: createProjectSchema,
				},
			},
		},
	},
	responses: {
		201: {
			content: {
				"application/json": {
					schema: z.object({
						project: projectSchema.openapi({}),
					}),
				},
			},
			description: "Project created successfully.",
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
		403: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "You do not have access to this organization.",
		},
	},
});

projects.openapi(createProject, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const body = c.req.valid("json");
	const {
		name,
		organizationId,
		repositoryId,
		description,
		visibility = "public",
	} = body;

	const userOrganization = await db.query.userOrganization.findFirst({
		where: {
			userId: {
				eq: user.id,
			},
			organizationId: {
				eq: organizationId,
			},
		},
		with: {
			organization: true,
		},
	});

	if (
		!userOrganization ||
		userOrganization.organization?.status === "deleted"
	) {
		throw new HTTPException(403, {
			message: "You do not have access to this organization",
		});
	}

	// Check project limits based on plan
	const existingProjects = await db.query.project.findMany({
		where: {
			organizationId: {
				eq: organizationId,
			},
			status: {
				ne: "deleted",
			},
		},
	});

	const projectCount = existingProjects.length;
	const isPro = userOrganization.organization?.plan === "pro";
	const proLimit = 10;
	const freeLimit = 2;
	const projectLimit = isPro ? proLimit : freeLimit;

	if (projectCount >= projectLimit) {
		throw new HTTPException(403, {
			message: isPro
				? `You have reached the limit of ${proLimit} projects for the Pro plan`
				: `You have reached the limit of ${freeLimit} projects for the Free plan. Please upgrade to Pro for up to ${proLimit} projects`,
		});
	}

	// Handle repository linking if repositoryId is provided
	let internalRepositoryId = null;
	if (repositoryId) {
		// repositoryId is actually the GitHub repo ID, we need to find our internal ID
		const repository = await db.query.repository.findFirst({
			where: {
				githubId: {
					eq: parseInt(repositoryId, 10),
				},
				userId: {
					eq: user.id,
				},
			},
		});

		if (!repository) {
			throw new HTTPException(404, {
				message:
					"Repository not found in our system. Please connect it first through GitHub integration.",
			});
		}

		// Check if a project already exists for this repository
		const existingProject = await db.query.project.findFirst({
			where: {
				repositoryId: {
					eq: repository.id,
				},
				status: {
					ne: "deleted",
				},
			},
		});

		if (existingProject) {
			throw new HTTPException(409, {
				message: "A project already exists for this repository",
			});
		}

		internalRepositoryId = repository.id;
	}

	const [newProject] = await db
		.insert(tables.project)
		.values({
			name,
			organizationId,
			repositoryId: internalRepositoryId,
			description: description || null,
			visibility,
		})
		.returning();

	return c.json(
		{
			project: newProject,
		},
		201,
	);
});

const deleteProject = createRoute({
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
			description: "Project deleted successfully.",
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
			description: "Project not found.",
		},
	},
});

projects.openapi(deleteProject, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const { id } = c.req.param();

	const userOrgs = await db.query.userOrganization.findMany({
		where: {
			userId: {
				eq: user.id,
			},
		},
		with: {
			organization: true,
		},
	});

	const orgIds = userOrgs.map((uo) => uo.organization!.id);

	const project = await db.query.project.findFirst({
		where: {
			id: {
				eq: id,
			},
			organizationId: {
				in: orgIds,
			},
		},
	});

	if (!project || project.status === "deleted") {
		throw new HTTPException(404, {
			message: "Project not found",
		});
	}

	await db
		.update(tables.project)
		.set({
			status: "deleted",
		})
		.where(eq(tables.project.id, id));

	return c.json({
		message: "Project deleted successfully",
	});
});

const createDocumentationProject = createRoute({
	method: "post",
	path: "/documentation",
	request: {
		body: {
			content: {
				"application/json": {
					schema: createDocumentationProjectSchema,
				},
			},
		},
	},
	responses: {
		201: {
			content: {
				"application/json": {
					schema: z.object({
						project: projectSchema.openapi({}),
					}),
				},
			},
			description: "Documentation project created successfully.",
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
		403: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "You do not have access to this organization or repository.",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Repository not found.",
		},
	},
});

projects.openapi(createDocumentationProject, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const body = c.req.valid("json");
	const {
		name,
		organizationId,
		repositoryId,
		description,
		visibility = "public",
	} = body;

	const userOrganization = await db.query.userOrganization.findFirst({
		where: {
			userId: {
				eq: user.id,
			},
			organizationId: {
				eq: organizationId,
			},
		},
		with: {
			organization: true,
		},
	});

	if (
		!userOrganization ||
		userOrganization.organization?.status === "deleted"
	) {
		throw new HTTPException(403, {
			message: "You do not have access to this organization",
		});
	}

	// Find or create the repository in our system
	// Note: repositoryId is actually the GitHub repo ID, not our internal repo ID
	let repository = await db.query.repository.findFirst({
		where: {
			githubId: {
				eq: parseInt(repositoryId, 10),
			},
			userId: {
				eq: user.id,
			},
		},
	});

	if (!repository) {
		// If repository doesn't exist in our system, we'll need to create it
		// For now, we'll return an error - in a real implementation, you'd fetch from GitHub API
		throw new HTTPException(404, {
			message:
				"Repository not found in our system. Please connect it first through GitHub integration.",
		});
	}

	// Check if a project already exists for this repository
	const existingProject = await db.query.project.findFirst({
		where: {
			repositoryId: {
				eq: repository.id,
			},
			status: {
				ne: "deleted",
			},
		},
	});

	if (existingProject) {
		throw new HTTPException(409, {
			message: "A project already exists for this repository",
		});
	}

	// Check project limits based on plan
	const existingProjects = await db.query.project.findMany({
		where: {
			organizationId: {
				eq: organizationId,
			},
			status: {
				ne: "deleted",
			},
		},
	});

	const projectCount = existingProjects.length;
	const isPro = userOrganization.organization?.plan === "pro";
	const proLimit = 10;
	const freeLimit = 2;
	const projectLimit = isPro ? proLimit : freeLimit;

	if (projectCount >= projectLimit) {
		throw new HTTPException(403, {
			message: isPro
				? `You have reached the limit of ${proLimit} projects for the Pro plan`
				: `You have reached the limit of ${freeLimit} projects for the Free plan. Please upgrade to Pro for up to ${proLimit} projects`,
		});
	}

	const [newProject] = await db
		.insert(tables.project)
		.values({
			name,
			organizationId,
			repositoryId: repository.id, // Use our internal repository ID
			description: description || null,
			visibility,
		})
		.returning();

	return c.json(
		{
			project: newProject,
		},
		201,
	);
});

export default projects;

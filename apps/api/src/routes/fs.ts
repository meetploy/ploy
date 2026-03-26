import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { db, ProjectStatus } from "@meetploy/db";

import type { ServerTypes } from "@/vars.js";

const fsRoutes = new OpenAPIHono<ServerTypes>();

// Helper to verify user has access to project
async function verifyProjectAccess(
	userId: string,
	projectId: string,
): Promise<{ projectId: string; organizationId: string }> {
	const userOrgs = await db.query.userOrganization.findMany({
		where: {
			userId,
		},
	});

	const orgIds = userOrgs.map((uo) => uo.organizationId);

	const project = await db.query.project.findFirst({
		where: {
			id: projectId,
			organizationId: {
				in: orgIds,
			},
		},
	});

	if (!project || project.status === ProjectStatus.DELETED) {
		throw new HTTPException(404, {
			message: "Project not found",
		});
	}

	return { projectId: project.id, organizationId: project.organizationId };
}

// Helper to verify user has access to an organization
async function verifyOrgAccess(
	userId: string,
	orgId: string,
): Promise<{ organizationId: string }> {
	const userOrg = await db.query.userOrganization.findFirst({
		where: {
			userId,
			organizationId: orgId,
		},
	});

	if (!userOrg) {
		throw new HTTPException(403, {
			message: "You do not have access to this organization",
		});
	}

	return { organizationId: orgId };
}

// ============================================================================
// Organization-level file storage routes
// ============================================================================

// List file storage resources for an organization
const listOrgFileStoragesRoute = createRoute({
	method: "get",
	path: "/org/{orgId}/file-storages",
	request: {
		params: z.object({
			orgId: z.string(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						fileStorages: z.array(
							z.object({
								id: z.string(),
								name: z.string(),
								createdAt: z.string(),
								updatedAt: z.string(),
								bindingsCount: z.number(),
							}),
						),
					}),
				},
			},
			description: "List of file storage resources for the organization",
		},
		401: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Unauthorized",
		},
		403: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Access denied to organization",
		},
	},
});

fsRoutes.openapi(listOrgFileStoragesRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { orgId } = c.req.param();

	await verifyOrgAccess(user.id, orgId);

	const fileStorages = await db.query.fileStorage.findMany({
		where: {
			organizationId: orgId,
		},
		with: {
			bindings: true,
		},
	});

	return c.json(
		{
			fileStorages: fileStorages.map((fs) => ({
				id: fs.id,
				name: fs.name,
				createdAt: fs.createdAt.toISOString(),
				updatedAt: fs.updatedAt.toISOString(),
				bindingsCount: fs.bindings?.length || 0,
			})),
		},
		200,
	);
});

// Browse file entries for an org-level file storage resource
const browseOrgFileStorageEntriesRoute = createRoute({
	method: "get",
	path: "/org/{orgId}/file-storages/{fsId}/entries",
	request: {
		params: z.object({
			orgId: z.string(),
			fsId: z.string(),
		}),
		query: z.object({
			limit: z.string().optional(),
			offset: z.string().optional(),
			search: z.string().optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						entries: z.array(
							z.object({
								key: z.string(),
								value: z.string(),
							}),
						),
						hasMore: z.boolean(),
						limit: z.number(),
						offset: z.number(),
					}),
				},
			},
			description: "File storage entries with pagination",
		},
		401: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Unauthorized",
		},
		403: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Access denied to organization",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "File storage resource not found",
		},
		500: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Failed to fetch file storage entries",
		},
	},
});

fsRoutes.openapi(browseOrgFileStorageEntriesRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { orgId, fsId } = c.req.param();
	const { limit: limitStr, offset: offsetStr } = c.req.valid("query");

	const limit = Math.min(Math.max(1, parseInt(limitStr || "50", 10)), 500);
	const offset = Math.max(0, parseInt(offsetStr || "0", 10));

	await verifyOrgAccess(user.id, orgId);

	// Verify the file storage resource belongs to this organization
	const fileStorageResource = await db.query.fileStorage.findFirst({
		where: {
			id: fsId,
			organizationId: orgId,
		},
	});

	if (!fileStorageResource) {
		throw new HTTPException(404, {
			message: "File storage resource not found in this organization",
		});
	}

	try {
		// File storage entries live in S3; return an empty list for now
		return c.json(
			{
				entries: [] as Array<{ key: string; value: string }>,
				hasMore: false,
				limit,
				offset,
			},
			200,
		);
	} catch (error) {
		if (error instanceof HTTPException) {
			throw error;
		}
		throw new HTTPException(500, {
			message:
				error instanceof Error
					? error.message
					: "Failed to fetch file storage entries",
		});
	}
});

// ============================================================================
// Project-level file storage routes
// ============================================================================

// List file storage bindings for a project
const listFileStorageBindingsRoute = createRoute({
	method: "get",
	path: "/{id}/file-storage-bindings",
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
						bindings: z.array(
							z.object({
								id: z.string(),
								bindingName: z.string(),
								fileStorageId: z.string(),
								fileStorageName: z.string(),
							}),
						),
					}),
				},
			},
			description: "List of file storage bindings for the project",
		},
		401: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Unauthorized",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Project not found",
		},
	},
});

fsRoutes.openapi(listFileStorageBindingsRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { id } = c.req.param();

	await verifyProjectAccess(user.id, id);

	// Get all file storage bindings for this project with file storage info
	const bindings = await db.query.projectFileStorageBinding.findMany({
		where: {
			projectId: id,
		},
		with: {
			fileStorage: true,
		},
	});

	return c.json(
		{
			bindings: bindings.map((b) => ({
				id: b.id,
				bindingName: b.bindingName,
				fileStorageId: b.fileStorageId,
				fileStorageName: b.fileStorage?.name || "unknown",
			})),
		},
		200,
	);
});

// Browse file entries for a project-bound file storage resource
const browseFileStorageEntriesRoute = createRoute({
	method: "get",
	path: "/{id}/file-storages/{fsId}/entries",
	request: {
		params: z.object({
			id: z.string(),
			fsId: z.string(),
		}),
		query: z.object({
			limit: z.string().optional(),
			offset: z.string().optional(),
			search: z.string().optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						entries: z.array(
							z.object({
								key: z.string(),
								value: z.string(),
							}),
						),
						hasMore: z.boolean(),
						limit: z.number(),
						offset: z.number(),
					}),
				},
			},
			description: "File storage entries with pagination",
		},
		401: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Unauthorized",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Project or file storage binding not found",
		},
		500: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Failed to fetch file storage entries",
		},
	},
});

fsRoutes.openapi(browseFileStorageEntriesRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { id, fsId } = c.req.param();
	const { limit: limitStr, offset: offsetStr } = c.req.valid("query");

	const limit = Math.min(Math.max(1, parseInt(limitStr || "50", 10)), 500);
	const offset = Math.max(0, parseInt(offsetStr || "0", 10));

	await verifyProjectAccess(user.id, id);

	// Verify the file storage binding exists for this project
	const binding = await db.query.projectFileStorageBinding.findFirst({
		where: {
			projectId: id,
			fileStorageId: fsId,
		},
	});

	if (!binding) {
		throw new HTTPException(404, {
			message: "File storage binding not found for this project",
		});
	}

	try {
		// File storage entries live in S3; return an empty list for now
		return c.json(
			{
				entries: [] as Array<{ key: string; value: string }>,
				hasMore: false,
				limit,
				offset,
			},
			200,
		);
	} catch (error) {
		if (error instanceof HTTPException) {
			throw error;
		}
		throw new HTTPException(500, {
			message:
				error instanceof Error
					? error.message
					: "Failed to fetch file storage entries",
		});
	}
});

export default fsRoutes;

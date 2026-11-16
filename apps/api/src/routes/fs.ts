import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { db, eq, ProjectStatus, sql, tables } from "@meetploy/db";
import {
	canManageOrganization,
	createS3FsObjectStore,
	createS3RequestClient,
	fsObjectPrefix,
	getS3Config,
	validateFsKey,
} from "@meetploy/shared";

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
			cursor: z.string().optional(),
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
								size: z.number(),
								etag: z.string(),
								uploaded: z.string(),
							}),
						),
						hasMore: z.boolean(),
						cursor: z.string().nullable(),
						limit: z.number(),
						/** False when this API has no object storage credentials. */
						configured: z.boolean(),
					}),
				},
			},
			description: "File storage entries in key order, with a cursor",
		},
		401: {
			content: {
				"application/json": { schema: z.object({ message: z.string() }) },
			},
			description: "Unauthorized",
		},
		403: {
			content: {
				"application/json": { schema: z.object({ message: z.string() }) },
			},
			description: "Access denied to organization",
		},
		404: {
			content: {
				"application/json": { schema: z.object({ message: z.string() }) },
			},
			description: "File storage resource or file not found",
		},
	},
});

async function findOrgFileStorage(userId: string, orgId: string, fsId: string) {
	await verifyOrgAccess(userId, orgId);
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
	return fileStorageResource;
}

function fileStorageObjects(organizationId: string, fsName: string) {
	const config = getS3Config();
	if (!config.bucket || !config.accessKeyId || !config.secretAccessKey) {
		return null;
	}
	const client = createS3RequestClient(
		{
			endpoint: config.endpoint,
			bucket: config.bucket,
			region: config.region || "auto",
			accessKeyId: config.accessKeyId,
			secretAccessKey: config.secretAccessKey,
		},
		async (input, init) => await fetch(input, init),
	);
	return createS3FsObjectStore(client, fsObjectPrefix(organizationId, fsName));
}

fsRoutes.openapi(browseOrgFileStorageEntriesRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { orgId, fsId } = c.req.param();
	const { limit: limitStr, cursor, search } = c.req.valid("query");
	const limit = Math.min(
		Math.max(1, parseInt(limitStr || "50", 10) || 50),
		500,
	);

	const fileStorageResource = await findOrgFileStorage(user.id, orgId, fsId);
	const store = fileStorageObjects(orgId, fileStorageResource.name);
	if (!store) {
		return c.json(
			{ entries: [], hasMore: false, cursor: null, limit, configured: false },
			200,
		);
	}

	const result = await store.list({
		prefix: search || undefined,
		limit,
		cursor: cursor || undefined,
	});
	return c.json(
		{
			entries: result.objects,
			hasMore: result.truncated,
			cursor: result.cursor ?? null,
			limit,
			configured: true,
		},
		200,
	);
});

// Download one file from an org-level file storage resource
const downloadOrgFileStorageEntryRoute = createRoute({
	method: "get",
	path: "/org/{orgId}/file-storages/{fsId}/download",
	request: {
		params: z.object({
			orgId: z.string(),
			fsId: z.string(),
		}),
		query: z.object({
			key: z.string(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/octet-stream": {
					schema: z.string().openapi({ format: "binary" }),
				},
			},
			description: "The file, as an attachment",
		},
		400: {
			content: {
				"application/json": { schema: z.object({ message: z.string() }) },
			},
			description: "Invalid key",
		},
		401: {
			content: {
				"application/json": { schema: z.object({ message: z.string() }) },
			},
			description: "Unauthorized",
		},
		403: {
			content: {
				"application/json": { schema: z.object({ message: z.string() }) },
			},
			description: "Access denied to organization",
		},
		404: {
			content: {
				"application/json": { schema: z.object({ message: z.string() }) },
			},
			description: "File storage resource or file not found",
		},
		503: {
			content: {
				"application/json": { schema: z.object({ message: z.string() }) },
			},
			description: "Object storage is not configured for the API",
		},
	},
});

fsRoutes.openapi(downloadOrgFileStorageEntryRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { orgId, fsId } = c.req.param();
	let key: string;
	try {
		key = validateFsKey(c.req.valid("query").key);
	} catch {
		throw new HTTPException(400, { message: "Invalid key" });
	}

	const fileStorageResource = await findOrgFileStorage(user.id, orgId, fsId);
	const store = fileStorageObjects(orgId, fileStorageResource.name);
	if (!store) {
		throw new HTTPException(503, {
			message: "Object storage is not configured for the API",
		});
	}
	const result = await store.get(key);
	if (!result?.body) {
		throw new HTTPException(404, { message: "File not found" });
	}

	// Customer uploads may be HTML or SVG: always download, never render.
	const filename = key.split("/").pop() ?? key;
	return new Response(result.body, {
		headers: {
			"Content-Type": result.meta.contentType,
			"Content-Length": String(result.meta.size),
			"Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
			"X-Content-Type-Options": "nosniff",
			"Content-Security-Policy": "default-src 'none'; sandbox",
			"Cache-Control": "private, no-store",
		},
	});
});

// Revoke every signed URL of an org-level file storage resource
const revokeOrgFileStorageSignedUrlsRoute = createRoute({
	method: "post",
	path: "/org/{orgId}/file-storages/{fsId}/revoke-signed-urls",
	request: {
		params: z.object({
			orgId: z.string(),
			fsId: z.string(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ signingVersion: z.number() }),
				},
			},
			description: "Signed URLs revoked",
		},
		401: {
			content: {
				"application/json": { schema: z.object({ message: z.string() }) },
			},
			description: "Unauthorized",
		},
		403: {
			content: {
				"application/json": { schema: z.object({ message: z.string() }) },
			},
			description: "Only organization owners and admins can revoke signed URLs",
		},
		404: {
			content: {
				"application/json": { schema: z.object({ message: z.string() }) },
			},
			description: "File storage resource not found",
		},
	},
});

fsRoutes.openapi(revokeOrgFileStorageSignedUrlsRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { orgId, fsId } = c.req.param();
	const membership = await db.query.userOrganization.findFirst({
		where: { userId: user.id, organizationId: orgId },
	});
	if (!membership || !canManageOrganization(membership.role)) {
		throw new HTTPException(403, {
			message:
				"You must be an owner or admin of this organization to revoke signed URLs",
		});
	}
	await findOrgFileStorage(user.id, orgId, fsId);

	const [updated] = await db
		.update(tables.fileStorage)
		.set({ signingVersion: sql`${tables.fileStorage.signingVersion} + 1` })
		.where(eq(tables.fileStorage.id, fsId))
		.returning({ signingVersion: tables.fileStorage.signingVersion });

	return c.json({ signingVersion: updated.signingVersion }, 200);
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

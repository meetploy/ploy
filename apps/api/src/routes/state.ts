import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { httpClient } from "@/lib/http-client.js";

import { db, ProjectStatus } from "@meetploy/db";

import type { ServerTypes } from "@/vars.js";

const stateRoutes = new OpenAPIHono<ServerTypes>();

const DB_SERVICE_URL = process.env.DB_SERVICE_URL || "http://localhost:4004";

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
// Organization-level state routes
// ============================================================================

// List state resources for an organization
const listOrgStatesRoute = createRoute({
	method: "get",
	path: "/org/{orgId}/states",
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
						states: z.array(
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
			description: "List of state resources for the organization",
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

stateRoutes.openapi(listOrgStatesRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { orgId } = c.req.param();

	await verifyOrgAccess(user.id, orgId);

	const states = await db.query.state.findMany({
		where: {
			organizationId: orgId,
		},
		with: {
			bindings: true,
		},
	});

	return c.json(
		{
			states: states.map((s) => ({
				id: s.id,
				name: s.name,
				createdAt: s.createdAt.toISOString(),
				updatedAt: s.updatedAt.toISOString(),
				bindingsCount: s.bindings?.length || 0,
			})),
		},
		200,
	);
});

// Browse state entries (key-value pairs) for an org-level state resource
const browseOrgStateEntriesRoute = createRoute({
	method: "get",
	path: "/org/{orgId}/states/{stateId}/entries",
	request: {
		params: z.object({
			orgId: z.string(),
			stateId: z.string(),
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
						total: z.number(),
						limit: z.number(),
						offset: z.number(),
					}),
				},
			},
			description: "State key-value entries with pagination",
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
			description: "State resource not found",
		},
		500: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Failed to fetch state entries",
		},
	},
});

stateRoutes.openapi(browseOrgStateEntriesRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { orgId, stateId } = c.req.param();
	const { limit: limitStr, offset: offsetStr, search } = c.req.valid("query");

	const limit = Math.min(Math.max(1, parseInt(limitStr || "50", 10)), 500);
	const offset = Math.max(0, parseInt(offsetStr || "0", 10));

	await verifyOrgAccess(user.id, orgId);

	// Verify the state resource belongs to this organization
	const stateResource = await db.query.state.findFirst({
		where: {
			id: stateId,
			organizationId: orgId,
		},
	});

	if (!stateResource) {
		throw new HTTPException(404, {
			message: "State resource not found in this organization",
		});
	}

	try {
		// Get total count (with optional search filter)
		const countQuery = search
			? "SELECT COUNT(*) as total FROM kv WHERE key LIKE ?"
			: "SELECT COUNT(*) as total FROM kv";
		const countParams = search ? [`%${search}%`] : [];

		const countResponse = await httpClient(`${DB_SERVICE_URL}/`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				databaseId: stateId,
				method: "prepare",
				query: countQuery,
				params: countParams,
			}),
		});

		const countResult = await countResponse.json();
		const total =
			countResult.success && countResult.results?.[0]
				? countResult.results[0].total || 0
				: 0;

		// Get paginated entries (with optional search filter)
		const dataQuery = search
			? "SELECT key, value FROM kv WHERE key LIKE ? ORDER BY key LIMIT ? OFFSET ?"
			: "SELECT key, value FROM kv ORDER BY key LIMIT ? OFFSET ?";
		const dataParams = search
			? [`%${search}%`, limit, offset]
			: [limit, offset];

		const dataResponse = await httpClient(`${DB_SERVICE_URL}/`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				databaseId: stateId,
				method: "prepare",
				query: dataQuery,
				params: dataParams,
			}),
		});

		const dataResult = await dataResponse.json();

		if (!dataResult.success) {
			throw new HTTPException(500, {
				message: dataResult.error || "Failed to fetch state entries",
			});
		}

		return c.json(
			{
				entries: (dataResult.results || []).map(
					(row: { key: string; value: string }) => ({
						key: row.key,
						value: row.value,
					}),
				),
				total,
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
					: "Failed to fetch state entries",
		});
	}
});

// ============================================================================
// Project-level state routes
// ============================================================================

// List state bindings for a project
const listStateBindingsRoute = createRoute({
	method: "get",
	path: "/{id}/state-bindings",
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
								stateId: z.string(),
								stateName: z.string(),
							}),
						),
					}),
				},
			},
			description: "List of state bindings for the project",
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

stateRoutes.openapi(listStateBindingsRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { id } = c.req.param();

	await verifyProjectAccess(user.id, id);

	// Get all state bindings for this project with state info
	const bindings = await db.query.projectStateBinding.findMany({
		where: {
			projectId: id,
		},
		with: {
			state: true,
		},
	});

	return c.json(
		{
			bindings: bindings.map((b) => ({
				id: b.id,
				bindingName: b.bindingName,
				stateId: b.stateId,
				stateName: b.state?.name || "unknown",
			})),
		},
		200,
	);
});

// Browse state entries (key-value pairs) for a project-bound state resource
const browseStateEntriesRoute = createRoute({
	method: "get",
	path: "/{id}/states/{stateId}/entries",
	request: {
		params: z.object({
			id: z.string(),
			stateId: z.string(),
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
						total: z.number(),
						limit: z.number(),
						offset: z.number(),
					}),
				},
			},
			description: "State key-value entries with pagination",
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
			description: "Project or state binding not found",
		},
		500: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Failed to fetch state entries",
		},
	},
});

stateRoutes.openapi(browseStateEntriesRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { id, stateId } = c.req.param();
	const { limit: limitStr, offset: offsetStr, search } = c.req.valid("query");

	const limit = Math.min(Math.max(1, parseInt(limitStr || "50", 10)), 500);
	const offset = Math.max(0, parseInt(offsetStr || "0", 10));

	await verifyProjectAccess(user.id, id);

	// Verify the state binding exists for this project
	const binding = await db.query.projectStateBinding.findFirst({
		where: {
			projectId: id,
			stateId,
		},
	});

	if (!binding) {
		throw new HTTPException(404, {
			message: "State binding not found for this project",
		});
	}

	try {
		// Get total count (with optional search filter)
		const countQuery = search
			? "SELECT COUNT(*) as total FROM kv WHERE key LIKE ?"
			: "SELECT COUNT(*) as total FROM kv";
		const countParams = search ? [`%${search}%`] : [];

		const countResponse = await httpClient(`${DB_SERVICE_URL}/`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				databaseId: stateId,
				method: "prepare",
				query: countQuery,
				params: countParams,
			}),
		});

		const countResult = await countResponse.json();
		const total =
			countResult.success && countResult.results?.[0]
				? countResult.results[0].total || 0
				: 0;

		// Get paginated entries (with optional search filter)
		const dataQuery = search
			? "SELECT key, value FROM kv WHERE key LIKE ? ORDER BY key LIMIT ? OFFSET ?"
			: "SELECT key, value FROM kv ORDER BY key LIMIT ? OFFSET ?";
		const dataParams = search
			? [`%${search}%`, limit, offset]
			: [limit, offset];

		const dataResponse = await httpClient(`${DB_SERVICE_URL}/`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				databaseId: stateId,
				method: "prepare",
				query: dataQuery,
				params: dataParams,
			}),
		});

		const dataResult = await dataResponse.json();

		if (!dataResult.success) {
			throw new HTTPException(500, {
				message: dataResult.error || "Failed to fetch state entries",
			});
		}

		return c.json(
			{
				entries: (dataResult.results || []).map(
					(row: { key: string; value: string }) => ({
						key: row.key,
						value: row.value,
					}),
				),
				total,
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
					: "Failed to fetch state entries",
		});
	}
});

export default stateRoutes;

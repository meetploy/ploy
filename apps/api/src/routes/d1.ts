import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { httpClient } from "@/lib/http-client.js";

import { db, ProjectStatus } from "@ploy/db";

import type { ServerTypes } from "@/vars.js";

const d1 = new OpenAPIHono<ServerTypes>();

const D1_SERVICE_URL = process.env.D1_SERVICE_URL || "http://localhost:4004";

// Helper to verify user has access to project and project uses D1
async function verifyProjectAccess(
	userId: string,
	projectId: string,
): Promise<{ projectId: string }> {
	const userOrgs = await db.query.userOrganization.findMany({
		where: {
			userId: {
				eq: userId,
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
				eq: projectId,
			},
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

	if (!project.usesD1) {
		throw new HTTPException(400, {
			message: "D1 database is not enabled for this project",
		});
	}

	return { projectId: project.id };
}

// Validate table name to prevent SQL injection
function validateTableName(tableName: string): boolean {
	return /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(tableName);
}

// Schema definitions
const d1ResultSchema = z.object({
	results: z.array(z.record(z.any())),
	success: z.boolean(),
	meta: z.object({
		duration: z.number(),
		rows_read: z.number(),
		rows_written: z.number(),
	}),
	error: z.string().optional(),
});

const executeQueryRoute = createRoute({
	method: "post",
	path: "/{id}/d1/query",
	request: {
		params: z.object({
			id: z.string(),
		}),
		body: {
			content: {
				"application/json": {
					schema: z.object({
						query: z.string().min(1).max(50000),
					}),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: d1ResultSchema,
				},
			},
			description: "SQL query executed successfully",
		},
		400: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "D1 not enabled or invalid query",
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
		500: {
			content: {
				"application/json": {
					schema: d1ResultSchema,
				},
			},
			description: "Query execution failed",
		},
	},
});

d1.openapi(executeQueryRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { id } = c.req.param();
	const { query } = c.req.valid("json");

	const { projectId } = await verifyProjectAccess(user.id, id);

	try {
		const response = await httpClient(`${D1_SERVICE_URL}/`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				projectId,
				method: "prepare",
				query,
			}),
		});

		const result = await response.json();
		return c.json(result);
	} catch (error) {
		return c.json(
			{
				results: [],
				success: false,
				meta: { duration: 0, rows_read: 0, rows_written: 0 },
				error:
					error instanceof Error ? error.message : "Query execution failed",
			},
			500,
		);
	}
});

const getTablesRoute = createRoute({
	method: "get",
	path: "/{id}/d1/tables",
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
						tables: z.array(
							z.object({
								name: z.string(),
							}),
						),
					}),
				},
			},
			description: "List of tables in the database",
		},
	},
});

d1.openapi(getTablesRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { id } = c.req.param();

	const { projectId } = await verifyProjectAccess(user.id, id);

	try {
		const response = await httpClient(`${D1_SERVICE_URL}/`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				projectId,
				method: "prepare",
				query:
					"SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
			}),
		});

		const result = await response.json();

		if (!result.success) {
			throw new HTTPException(500, {
				message: result.error || "Failed to fetch tables",
			});
		}

		return c.json({
			tables: result.results.map((row: { name: string }) => ({
				name: row.name,
			})),
		});
	} catch (error) {
		if (error instanceof HTTPException) {
			throw error;
		}
		throw new HTTPException(500, {
			message:
				error instanceof Error ? error.message : "Failed to fetch tables",
		});
	}
});

const getTableDataRoute = createRoute({
	method: "get",
	path: "/{id}/d1/tables/{tableName}",
	request: {
		params: z.object({
			id: z.string(),
			tableName: z.string(),
		}),
		query: z.object({
			limit: z.string().optional(),
			offset: z.string().optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						data: z.array(z.record(z.any())),
						columns: z.array(z.string()),
						total: z.number(),
						limit: z.number(),
						offset: z.number(),
					}),
				},
			},
			description: "Table data with pagination",
		},
	},
});

d1.openapi(getTableDataRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { id, tableName } = c.req.param();
	const { limit: limitStr, offset: offsetStr } = c.req.valid("query");

	// Validate table name
	if (!validateTableName(tableName)) {
		throw new HTTPException(400, {
			message: "Invalid table name",
		});
	}

	const limit = Math.min(Math.max(1, parseInt(limitStr || "50", 10)), 500);
	const offset = Math.max(0, parseInt(offsetStr || "0", 10));

	const { projectId } = await verifyProjectAccess(user.id, id);

	try {
		// Verify table exists
		const tablesResponse = await httpClient(`${D1_SERVICE_URL}/`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				projectId,
				method: "prepare",
				query: "SELECT name FROM sqlite_master WHERE type='table' AND name = ?",
				params: [tableName],
			}),
		});

		const tablesResult = await tablesResponse.json();

		if (!tablesResult.success || tablesResult.results.length === 0) {
			throw new HTTPException(404, {
				message: "Table not found",
			});
		}

		// Get total count
		const countResponse = await httpClient(`${D1_SERVICE_URL}/`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				projectId,
				method: "prepare",
				query: `SELECT COUNT(*) as total FROM "${tableName}"`,
			}),
		});

		const countResult = await countResponse.json();
		const total = countResult.success ? countResult.results[0]?.total || 0 : 0;

		// Get paginated data
		const dataResponse = await httpClient(`${D1_SERVICE_URL}/`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				projectId,
				method: "prepare",
				query: `SELECT * FROM "${tableName}" LIMIT ? OFFSET ?`,
				params: [limit, offset],
			}),
		});

		const dataResult = await dataResponse.json();

		if (!dataResult.success) {
			throw new HTTPException(500, {
				message: dataResult.error || "Failed to fetch table data",
			});
		}

		// Extract column names from first result
		const columns =
			dataResult.results.length > 0 ? Object.keys(dataResult.results[0]) : [];

		return c.json({
			data: dataResult.results,
			columns,
			total,
			limit,
			offset,
		});
	} catch (error) {
		if (error instanceof HTTPException) {
			throw error;
		}
		throw new HTTPException(500, {
			message:
				error instanceof Error ? error.message : "Failed to fetch table data",
		});
	}
});

export default d1;

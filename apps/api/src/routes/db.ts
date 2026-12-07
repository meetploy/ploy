import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import {
	deleteDatabaseStorage,
	postToDbService,
} from "@/lib/db-service-client.js";

import {
	and,
	db,
	eq,
	InternalUsageKind,
	OrganizationPlan,
	OrganizationStatus,
	ProjectStatus,
	tables,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";
import { canManageOrganization, isPaidPlan } from "@meetploy/shared";

import type { ServerTypes } from "@/vars.js";

const dbRoutes = new OpenAPIHono<ServerTypes>();

// Helper to verify user has access to project and get binding info
async function verifyBindingAccess(
	userId: string,
	projectId: string,
	bindingName: string,
): Promise<{ databaseId: string; projectId: string }> {
	const userOrgs = await db.query.userOrganization.findMany({
		where: {
			userId,
		},
		with: {
			organization: true,
		},
	});

	const orgIds = userOrgs
		.filter(
			(
				uo,
			): uo is typeof uo & {
				organization: NonNullable<typeof uo.organization>;
			} => uo.organization !== null,
		)
		.map((uo) => uo.organization.id);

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

	// Find the binding for this project
	const binding = await db.query.projectDatabaseBinding.findFirst({
		where: {
			projectId: project.id,
			bindingName,
		},
	});

	if (!binding) {
		throw new HTTPException(400, {
			message: `Database binding '${bindingName}' not found for this project`,
		});
	}

	return { databaseId: binding.databaseId, projectId: project.id };
}

// Helper to verify project access and return organization info with binding
async function verifyBindingAccessWithOrg(
	userId: string,
	projectId: string,
	bindingName: string,
): Promise<{
	databaseId: string;
	projectId: string;
	organizationId: string;
	organizationPlan: string;
	organizationRole: string | undefined;
}> {
	const userOrgs = await db.query.userOrganization.findMany({
		where: {
			userId,
		},
		with: {
			organization: true,
		},
	});

	const orgIds = userOrgs
		.filter(
			(
				uo,
			): uo is typeof uo & {
				organization: NonNullable<typeof uo.organization>;
			} => uo.organization !== null,
		)
		.map((uo) => uo.organization.id);

	const project = await db.query.project.findFirst({
		where: {
			id: projectId,
			organizationId: {
				in: orgIds,
			},
		},
		with: {
			organization: true,
		},
	});

	if (!project || project.status === ProjectStatus.DELETED) {
		throw new HTTPException(404, {
			message: "Project not found",
		});
	}

	// Find the binding for this project
	const binding = await db.query.projectDatabaseBinding.findFirst({
		where: {
			projectId: project.id,
			bindingName,
		},
	});

	if (!binding) {
		throw new HTTPException(400, {
			message: `Database binding '${bindingName}' not found for this project`,
		});
	}

	return {
		databaseId: binding.databaseId,
		projectId: project.id,
		organizationId: project.organizationId,
		organizationPlan: project.organization?.plan ?? OrganizationPlan.FREE,
		organizationRole: userOrgs.find(
			(uo) => uo.organizationId === project.organizationId,
		)?.role,
	};
}

// Types for database schema
interface ColumnSchema {
	name: string;
	type: string;
	notNull: boolean;
	primaryKey: boolean;
}

interface TableSchema {
	name: string;
	columns: ColumnSchema[];
}

// Fetch database schema (tables and columns)
async function fetchDatabaseSchema(databaseId: string): Promise<TableSchema[]> {
	// Get all tables
	const tablesResponse = await postToDbService(
		{
			databaseId,
			method: "prepare",
			query:
				"SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
		},
		{
			databaseId,
			operation: "fetch database schema tables",
			method: "prepare",
		},
	);
	const tablesResult = (await tablesResponse.json()) as {
		success: boolean;
		results: { name: string }[];
	};

	if (!tablesResult.success) {
		return [];
	}

	const schemas: TableSchema[] = [];

	for (const table of tablesResult.results) {
		// Get column info for each table using PRAGMA
		const columnsResponse = await postToDbService(
			{
				databaseId,
				method: "prepare",
				query: `PRAGMA table_info("${table.name}")`,
			},
			{
				databaseId,
				operation: "fetch database schema columns",
				method: "prepare",
				query: `PRAGMA table_info("${table.name}")`,
			},
		);
		const columnsResult = (await columnsResponse.json()) as {
			success: boolean;
			results: { name: string; type: string; notnull: number; pk: number }[];
		};

		if (columnsResult.success) {
			schemas.push({
				name: table.name,
				columns: columnsResult.results.map((col) => ({
					name: col.name,
					type: col.type ?? "TEXT",
					notNull: col.notnull === 1,
					primaryKey: col.pk === 1,
				})),
			});
		}
	}

	return schemas;
}

// Build system prompt for SQL generation
function buildSqlGenerationPrompt(schema: TableSchema[]): string {
	if (schema.length === 0) {
		return `You are a SQLite SQL query generator. The database appears to be empty with no tables defined.

Please inform the user that no tables exist yet and suggest they create tables first.`;
	}

	const schemaDescription = schema
		.map((table) => {
			const columns = table.columns
				.map((col) => {
					const constraints = [];
					if (col.primaryKey) {
						constraints.push("PRIMARY KEY");
					}
					if (col.notNull) {
						constraints.push("NOT NULL");
					}
					const constraintStr =
						constraints.length > 0 ? ` (${constraints.join(", ")})` : "";
					return `  ${col.name} ${col.type}${constraintStr}`;
				})
				.join("\n");
			return `TABLE: ${table.name}\n${columns}`;
		})
		.join("\n\n");

	return `You are a SQLite SQL query generator for a database. Generate valid SQLite SQL queries based on the user's natural language request.

DATABASE SCHEMA:
${schemaDescription}

RULES:
1. Generate only valid SQLite SQL syntax
2. Use only the tables and columns defined in the schema above
3. For SELECT queries, be specific about columns when possible
4. Include appropriate WHERE clauses for filtering
5. Use proper JOINs when relating multiple tables
6. Add LIMIT clauses for potentially large result sets (default to 100)
7. Return ONLY the SQL query wrapped in a \`\`\`sql code block
8. If the request is unclear or cannot be accomplished with the given schema, explain why briefly after the SQL block
9. Never generate DROP, TRUNCATE, or other destructive DDL without explicit user request
10. For INSERT/UPDATE/DELETE, remind the user to review carefully before executing

IMPORTANT: The user will manually review and execute the query. Generate safe, readable SQL.`;
}

// Parse SQL from LLM response
function parseSqlResponse(content: string): {
	query: string;
	explanation?: string;
} {
	// Try to extract SQL from markdown code block
	const sqlMatch = content.match(/```sql\n?([\s\S]*?)\n?```/i);
	if (sqlMatch) {
		const query = sqlMatch[1].trim();
		const explanation = content.replace(sqlMatch[0], "").trim() || undefined;
		return { query, explanation };
	}

	// If no code block, return the whole content as the query
	return { query: content.trim() };
}

// Validate table name to prevent SQL injection
function validateTableName(tableName: string): boolean {
	return /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(tableName);
}

function quoteIdentifier(name: string): string {
	return `"${name.replace(/"/g, '""')}"`;
}

// Drop every user-created object in the database, leaving it empty. Internal
// SQLite objects are left untouched.
async function resetDatabase(databaseId: string): Promise<{
	droppedTables: number;
}> {
	const objectsResponse = await postToDbService(
		{
			databaseId,
			method: "prepare",
			query:
				"SELECT type, name FROM sqlite_master WHERE type IN ('table', 'view', 'trigger', 'index') AND name NOT LIKE 'sqlite_%'",
		},
		{
			databaseId,
			operation: "list database objects for reset",
			method: "prepare",
		},
	);

	const objectsResult = (await objectsResponse.json()) as {
		success: boolean;
		results: { type: string; name: string }[];
		error?: string;
	};

	if (!objectsResult.success) {
		throw new HTTPException(500, {
			message: objectsResult.error ?? "Failed to inspect database",
		});
	}

	// Triggers and views first so dropping their tables cannot fail, indexes
	// before tables for the same reason.
	const dropOrder = ["trigger", "view", "index", "table"] as const;
	const statements = dropOrder.flatMap((type) =>
		objectsResult.results
			.filter((object) => object.type === type)
			.map((object) => ({
				query: `DROP ${type.toUpperCase()} IF EXISTS ${quoteIdentifier(object.name)}`,
			})),
	);

	const droppedTables = objectsResult.results.filter(
		(object) => object.type === "table",
	).length;

	if (statements.length === 0) {
		return { droppedTables: 0 };
	}

	const dropResponse = await postToDbService(
		{
			databaseId,
			method: "batch",
			statements,
		},
		{
			databaseId,
			operation: "reset database",
			method: "batch",
		},
	);

	if (!dropResponse.ok) {
		const dropResult = (await dropResponse.json()) as { error?: string };
		throw new HTTPException(500, {
			message: dropResult.error ?? "Failed to reset database",
		});
	}

	logger.info("Database reset", { databaseId, droppedTables });

	return { droppedTables };
}

const resetResponseSchema = z.object({
	success: z.boolean(),
	droppedTables: z.number(),
});

const resetConfirmationSchema = z.object({
	confirm: z.literal("DELETE"),
});

// Schema definitions
const dbResultSchema = z.object({
	results: z.array(z.record(z.string(), z.any())),
	success: z.boolean(),
	meta: z.object({
		duration: z.number(),
		rows_read: z.number(),
		rows_written: z.number(),
	}),
	error: z.string().optional(),
});

// When `multiple` is set, the query is split into individual statements that
// run one by one and we return a list of results (one per statement).
const dbQueryResponseSchema = z.union([
	dbResultSchema,
	z.array(dbResultSchema),
]);

const READ_ONLY_QUERY_MESSAGE =
	"Only organization owners and admins can run statements that change data or schema. Your role can run read-only queries.";

/**
 * Members who cannot manage the organization query through a connection the
 * database keeps read-only (a read-only SQLite connection or libSQL token), so
 * the database itself refuses their writes, however the SQL is written.
 */
function queryMustBeReadOnly(organizationRole: string | undefined): boolean {
	return !canManageOrganization(organizationRole);
}

const executeQueryRoute = createRoute({
	method: "post",
	path: "/{id}/db/{bindingName}/query",
	request: {
		params: z.object({
			id: z.string(),
			bindingName: z.string(),
		}),
		body: {
			content: {
				"application/json": {
					schema: z.object({
						query: z.string().min(1).max(50000),
						multiple: z.boolean().optional(),
					}),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: dbQueryResponseSchema,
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
			description: "Database binding not found or invalid query",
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
			description:
				"The query would change the database and the caller is not an organization owner or admin",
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
					schema: dbResultSchema,
				},
			},
			description: "Query execution failed",
		},
	},
});

dbRoutes.openapi(executeQueryRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { id, bindingName } = c.req.param();
	const { query, multiple } = c.req.valid("json");

	const { databaseId, organizationRole } = await verifyBindingAccessWithOrg(
		user.id,
		id,
		bindingName,
	);
	const readOnly = queryMustBeReadOnly(organizationRole);

	const method = multiple ? "multi" : "prepare";

	try {
		const response = await postToDbService(
			{
				databaseId,
				method,
				query,
				readOnly,
			},
			{
				databaseId,
				operation: "execute project sql query",
				method,
				query,
			},
		);

		const result = await response.json();
		if (readOnly && response.status === 403) {
			return c.json({ message: READ_ONLY_QUERY_MESSAGE }, 403);
		}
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
	path: "/{id}/db/{bindingName}/tables",
	request: {
		params: z.object({
			id: z.string(),
			bindingName: z.string(),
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

dbRoutes.openapi(getTablesRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { id, bindingName } = c.req.param();

	const { databaseId } = await verifyBindingAccess(user.id, id, bindingName);

	try {
		const response = await postToDbService(
			{
				databaseId,
				method: "prepare",
				query:
					"SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
			},
			{
				databaseId,
				operation: "list project database tables",
				method: "prepare",
			},
		);

		const result = await response.json();

		if (!result.success) {
			throw new HTTPException(500, {
				message: result.error ?? "Failed to fetch tables",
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
	path: "/{id}/db/{bindingName}/tables/{tableName}",
	request: {
		params: z.object({
			id: z.string(),
			bindingName: z.string(),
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
						data: z.array(z.record(z.string(), z.any())),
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

dbRoutes.openapi(getTableDataRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { id, bindingName, tableName } = c.req.param();
	const { limit: limitStr, offset: offsetStr } = c.req.valid("query");

	// Validate table name
	if (!validateTableName(tableName)) {
		throw new HTTPException(400, {
			message: "Invalid table name",
		});
	}

	const limit = Math.min(Math.max(1, parseInt(limitStr ?? "50", 10)), 500);
	const offset = Math.max(0, parseInt(offsetStr ?? "0", 10));

	const { databaseId } = await verifyBindingAccess(user.id, id, bindingName);

	try {
		// Verify table exists
		const tablesResponse = await postToDbService(
			{
				databaseId,
				method: "prepare",
				query: "SELECT name FROM sqlite_master WHERE type='table' AND name = ?",
				params: [tableName],
			},
			{
				databaseId,
				operation: "verify project database table",
				method: "prepare",
				query: "SELECT name FROM sqlite_master WHERE type='table' AND name = ?",
			},
		);

		const tablesResult = await tablesResponse.json();

		if (!tablesResult.success || tablesResult.results.length === 0) {
			throw new HTTPException(404, {
				message: "Table not found",
			});
		}

		// Get total count
		const countResponse = await postToDbService(
			{
				databaseId,
				method: "prepare",
				query: `SELECT COUNT(*) as total FROM "${tableName}"`,
			},
			{
				databaseId,
				operation: "count project database table rows",
				method: "prepare",
				query: `SELECT COUNT(*) as total FROM "${tableName}"`,
			},
		);

		const countResult = await countResponse.json();
		const total = countResult.success
			? (countResult.results[0]?.total ?? 0)
			: 0;

		// Get paginated data
		const dataResponse = await postToDbService(
			{
				databaseId,
				method: "prepare",
				query: `SELECT * FROM "${tableName}" LIMIT ? OFFSET ?`,
				params: [limit, offset],
			},
			{
				databaseId,
				operation: "fetch project database table rows",
				method: "prepare",
				query: `SELECT * FROM "${tableName}" LIMIT ? OFFSET ?`,
			},
		);

		const dataResult = await dataResponse.json();

		if (!dataResult.success) {
			throw new HTTPException(500, {
				message: dataResult.error ?? "Failed to fetch table data",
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

// Get schema for project database (tables with columns)
const getSchemaRoute = createRoute({
	method: "get",
	path: "/{id}/db/{bindingName}/schema",
	request: {
		params: z.object({
			id: z.string(),
			bindingName: z.string(),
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
								columns: z.array(
									z.object({
										name: z.string(),
										type: z.string(),
										notNull: z.boolean(),
										primaryKey: z.boolean(),
									}),
								),
							}),
						),
					}),
				},
			},
			description: "Database schema with tables and columns",
		},
	},
});

dbRoutes.openapi(getSchemaRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { id, bindingName } = c.req.param();

	const { databaseId } = await verifyBindingAccess(user.id, id, bindingName);

	try {
		const schema = await fetchDatabaseSchema(databaseId);
		return c.json({ tables: schema });
	} catch (error) {
		if (error instanceof HTTPException) {
			throw error;
		}
		throw new HTTPException(500, {
			message:
				error instanceof Error ? error.message : "Failed to fetch schema",
		});
	}
});

// AI SQL Query Generation
const LLM_GATEWAY_BASE_URL =
	process.env.LLM_GATEWAY_BASE_URL ?? "https://api.llmgateway.io";
const LLM_DEFAULT_MODEL = process.env.LLM_DEFAULT_MODEL ?? "gpt-5.2";

const generateQueryRoute = createRoute({
	method: "post",
	path: "/{id}/db/{bindingName}/generate-query",
	request: {
		params: z.object({
			id: z.string(),
			bindingName: z.string(),
		}),
		body: {
			content: {
				"application/json": {
					schema: z.object({
						prompt: z.string().min(1).max(2000),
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
						query: z.string(),
						explanation: z.string().nullish(),
					}),
				},
			},
			description: "SQL query generated successfully",
		},
		400: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Database binding not found or invalid request",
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
						upgrade_url: z.string(),
					}),
				},
			},
			description: "Pro plan required",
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
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Query generation failed",
		},
		503: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "AI service not configured",
		},
	},
});

dbRoutes.openapi(generateQueryRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const apiKey = process.env.LLM_GATEWAY_API_KEY;
	if (!apiKey) {
		throw new HTTPException(503, { message: "AI service not configured" });
	}

	const { id, bindingName } = c.req.param();
	const { prompt } = c.req.valid("json");

	// Verify project access and get organization info
	const { databaseId, projectId, organizationId, organizationPlan } =
		await verifyBindingAccessWithOrg(user.id, id, bindingName);

	// Check Pro plan requirement
	if (!isPaidPlan(organizationPlan)) {
		return c.json(
			{
				message:
					"Pro plan required. AI query generation requires a Pro plan. Please upgrade to use this feature.",
				upgrade_url: `/dashboard/${organizationId}/settings/billing`,
			},
			403,
		);
	}

	try {
		// Fetch database schema
		const schema = await fetchDatabaseSchema(databaseId);

		// Build system prompt with schema
		const systemPrompt = buildSqlGenerationPrompt(schema);

		// Call LLM Gateway
		const response = await fetch(
			`${LLM_GATEWAY_BASE_URL}/v1/chat/completions`,
			{
				method: "POST",
				headers: {
					Authorization: `Bearer ${apiKey}`,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({
					model: LLM_DEFAULT_MODEL,
					messages: [
						{ role: "system", content: systemPrompt },
						{ role: "user", content: prompt },
					],
					temperature: 0.1,
					max_tokens: 1000,
				}),
			},
		);

		if (!response.ok) {
			const errorText = await response.text();
			logger.error("LLM Gateway request failed", {
				status: response.status,
				error: errorText,
			});
			throw new HTTPException(500, {
				message: "Failed to generate query",
			});
		}

		const responseData = (await response.json()) as {
			choices?: { message?: { content?: string } }[];
			model?: string;
			usage?: {
				prompt_tokens?: number;
				completion_tokens?: number;
				cost_usd_total?: number;
			};
		};

		// Log AI usage for billing
		const aiCost = responseData?.usage?.cost_usd_total;
		try {
			await db.insert(tables.internalUsageLog).values({
				organizationId,
				projectId,
				userId: user.id,
				kind: InternalUsageKind.AI_SQL,
				model: responseData?.model ?? LLM_DEFAULT_MODEL,
				inputTokens: responseData?.usage?.prompt_tokens,
				outputTokens: responseData?.usage?.completion_tokens,
				price: aiCost !== undefined && aiCost !== null ? String(aiCost) : null,
				metadata: {
					promptLength: prompt.length,
					schemaTablesCount: schema.length,
				},
			});
		} catch (logError) {
			logger.warn("Failed to log AI usage", {
				organizationId,
				projectId,
				error: logError instanceof Error ? logError.message : String(logError),
			});
		}

		// Extract and parse the generated SQL
		const generatedContent = responseData.choices?.[0]?.message?.content ?? "";
		const { query, explanation } = parseSqlResponse(generatedContent);

		return c.json({ query, explanation: explanation ?? null }, 200);
	} catch (error) {
		if (error instanceof HTTPException) {
			throw error;
		}
		logger.error("Failed to generate SQL query", {
			projectId,
			error: error instanceof Error ? error.message : String(error),
		});
		throw new HTTPException(500, {
			message:
				error instanceof Error ? error.message : "Failed to generate query",
		});
	}
});

// List database bindings for a project
const listBindingsRoute = createRoute({
	method: "get",
	path: "/{id}/database-bindings",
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
								databaseId: z.string(),
								databaseName: z.string(),
								region: z.string(),
							}),
						),
					}),
				},
			},
			description: "List of database bindings for the project",
		},
	},
});

dbRoutes.openapi(listBindingsRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { id } = c.req.param();

	// Verify user has access to the project
	const userOrgs = await db.query.userOrganization.findMany({
		where: {
			userId: user.id,
		},
	});

	const orgIds = userOrgs.map((uo) => uo.organizationId);

	const project = await db.query.project.findFirst({
		where: {
			id,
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

	// Get all bindings for this project with database info
	const bindings = await db.query.projectDatabaseBinding.findMany({
		where: {
			projectId: project.id,
		},
		with: {
			database: true,
		},
	});

	return c.json({
		bindings: bindings.map((b) => ({
			id: b.id,
			bindingName: b.bindingName,
			databaseId: b.databaseId,
			databaseName: b.database?.name ?? "unknown",
			region: b.database?.region ?? "us-central1",
		})),
	});
});

// Reset (drop all tables of) a project database
const resetProjectDatabaseRoute = createRoute({
	method: "post",
	path: "/{id}/db/{bindingName}/reset",
	request: {
		params: z.object({
			id: z.string(),
			bindingName: z.string(),
		}),
		body: {
			content: {
				"application/json": {
					schema: resetConfirmationSchema,
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: resetResponseSchema,
				},
			},
			description: "Database reset successfully",
		},
		403: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Insufficient organization role",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Project or binding not found",
		},
	},
});

dbRoutes.openapi(resetProjectDatabaseRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { id, bindingName } = c.req.param();

	const { databaseId, organizationRole } = await verifyBindingAccessWithOrg(
		user.id,
		id,
		bindingName,
	);

	if (!canManageOrganization(organizationRole)) {
		throw new HTTPException(403, {
			message:
				"You must be an owner or admin of this organization to reset the database",
		});
	}

	const { droppedTables } = await resetDatabase(databaseId);

	return c.json({ success: true, droppedTables }, 200);
});

// ============================================================================
// Organization-level database routes (direct database access without project binding)
// ============================================================================

// Helper to verify user has access to an organization's database
async function verifyOrgDatabaseAccess(
	userId: string,
	orgId: string,
	databaseId: string,
): Promise<{
	databaseId: string;
	databaseName: string;
	organizationId: string;
	organizationPlan: string;
	organizationRole: string;
}> {
	const userOrg = await db.query.userOrganization.findFirst({
		where: {
			userId,
			organizationId: orgId,
		},
		with: {
			organization: true,
		},
	});

	if (
		!userOrg?.organization ||
		userOrg.organization.status === OrganizationStatus.DELETED
	) {
		throw new HTTPException(403, {
			message: "You do not have access to this organization",
		});
	}

	const database = await db.query.database.findFirst({
		where: {
			id: databaseId,
			organizationId: orgId,
		},
	});

	if (!database) {
		throw new HTTPException(404, {
			message: "Database not found in this organization",
		});
	}

	return {
		databaseId: database.id,
		databaseName: database.name,
		organizationId: orgId,
		organizationPlan: userOrg.organization.plan,
		organizationRole: userOrg.role,
	};
}

// Execute query on org database
const executeOrgQueryRoute = createRoute({
	method: "post",
	path: "/org/{orgId}/db/{databaseId}/query",
	request: {
		params: z.object({
			orgId: z.string(),
			databaseId: z.string(),
		}),
		body: {
			content: {
				"application/json": {
					schema: z.object({
						query: z.string().min(1).max(50000),
						multiple: z.boolean().optional(),
					}),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: dbQueryResponseSchema,
				},
			},
			description: "SQL query executed successfully",
		},
		403: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description:
				"Access denied to organization, or the query would change the database and the caller is not an organization owner or admin",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Database not found",
		},
		500: {
			content: {
				"application/json": {
					schema: dbResultSchema,
				},
			},
			description: "Query execution failed",
		},
	},
});

dbRoutes.openapi(executeOrgQueryRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { orgId, databaseId } = c.req.param();
	const { query, multiple } = c.req.valid("json");

	const { organizationRole } = await verifyOrgDatabaseAccess(
		user.id,
		orgId,
		databaseId,
	);
	const readOnly = queryMustBeReadOnly(organizationRole);

	const method = multiple ? "multi" : "prepare";

	try {
		const response = await postToDbService(
			{
				databaseId,
				method,
				query,
				readOnly,
			},
			{
				databaseId,
				operation: "execute organization sql query",
				method,
				query,
			},
		);

		const result = await response.json();
		if (readOnly && response.status === 403) {
			return c.json({ message: READ_ONLY_QUERY_MESSAGE }, 403);
		}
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

// Get tables for org database
const getOrgTablesRoute = createRoute({
	method: "get",
	path: "/org/{orgId}/db/{databaseId}/tables",
	request: {
		params: z.object({
			orgId: z.string(),
			databaseId: z.string(),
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

dbRoutes.openapi(getOrgTablesRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { orgId, databaseId } = c.req.param();

	await verifyOrgDatabaseAccess(user.id, orgId, databaseId);

	try {
		const response = await postToDbService(
			{
				databaseId,
				method: "prepare",
				query:
					"SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
			},
			{
				databaseId,
				operation: "list organization database tables",
				method: "prepare",
			},
		);

		const result = await response.json();

		if (!result.success) {
			throw new HTTPException(500, {
				message: result.error ?? "Failed to fetch tables",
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

// Get schema for org database (tables with columns)
const getOrgSchemaRoute = createRoute({
	method: "get",
	path: "/org/{orgId}/db/{databaseId}/schema",
	request: {
		params: z.object({
			orgId: z.string(),
			databaseId: z.string(),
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
								columns: z.array(
									z.object({
										name: z.string(),
										type: z.string(),
										notNull: z.boolean(),
										primaryKey: z.boolean(),
									}),
								),
							}),
						),
					}),
				},
			},
			description: "Database schema with tables and columns",
		},
	},
});

dbRoutes.openapi(getOrgSchemaRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { orgId, databaseId } = c.req.param();

	await verifyOrgDatabaseAccess(user.id, orgId, databaseId);

	try {
		const schema = await fetchDatabaseSchema(databaseId);
		return c.json({ tables: schema });
	} catch (error) {
		if (error instanceof HTTPException) {
			throw error;
		}
		throw new HTTPException(500, {
			message:
				error instanceof Error ? error.message : "Failed to fetch schema",
		});
	}
});

// Get table data for org database
const getOrgTableDataRoute = createRoute({
	method: "get",
	path: "/org/{orgId}/db/{databaseId}/tables/{tableName}",
	request: {
		params: z.object({
			orgId: z.string(),
			databaseId: z.string(),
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
						data: z.array(z.record(z.string(), z.any())),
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

dbRoutes.openapi(getOrgTableDataRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { orgId, databaseId, tableName } = c.req.param();
	const { limit: limitStr, offset: offsetStr } = c.req.valid("query");

	if (!validateTableName(tableName)) {
		throw new HTTPException(400, {
			message: "Invalid table name",
		});
	}

	const limit = Math.min(Math.max(1, parseInt(limitStr ?? "50", 10)), 500);
	const offset = Math.max(0, parseInt(offsetStr ?? "0", 10));

	await verifyOrgDatabaseAccess(user.id, orgId, databaseId);

	try {
		// Verify table exists
		const tablesResponse = await postToDbService(
			{
				databaseId,
				method: "prepare",
				query: "SELECT name FROM sqlite_master WHERE type='table' AND name = ?",
				params: [tableName],
			},
			{
				databaseId,
				operation: "verify organization database table",
				method: "prepare",
				query: "SELECT name FROM sqlite_master WHERE type='table' AND name = ?",
			},
		);

		const tablesResult = await tablesResponse.json();

		if (!tablesResult.success || tablesResult.results.length === 0) {
			throw new HTTPException(404, {
				message: "Table not found",
			});
		}

		// Get total count
		const countResponse = await postToDbService(
			{
				databaseId,
				method: "prepare",
				query: `SELECT COUNT(*) as total FROM "${tableName}"`,
			},
			{
				databaseId,
				operation: "count organization database table rows",
				method: "prepare",
				query: `SELECT COUNT(*) as total FROM "${tableName}"`,
			},
		);

		const countResult = await countResponse.json();
		const total = countResult.success
			? (countResult.results[0]?.total ?? 0)
			: 0;

		// Get paginated data
		const dataResponse = await postToDbService(
			{
				databaseId,
				method: "prepare",
				query: `SELECT * FROM "${tableName}" LIMIT ? OFFSET ?`,
				params: [limit, offset],
			},
			{
				databaseId,
				operation: "fetch organization database table rows",
				method: "prepare",
				query: `SELECT * FROM "${tableName}" LIMIT ? OFFSET ?`,
			},
		);

		const dataResult = await dataResponse.json();

		if (!dataResult.success) {
			throw new HTTPException(500, {
				message: dataResult.error ?? "Failed to fetch table data",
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

// AI SQL Query Generation for org databases
const generateOrgQueryRoute = createRoute({
	method: "post",
	path: "/org/{orgId}/db/{databaseId}/generate-query",
	request: {
		params: z.object({
			orgId: z.string(),
			databaseId: z.string(),
		}),
		body: {
			content: {
				"application/json": {
					schema: z.object({
						prompt: z.string().min(1).max(2000),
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
						query: z.string(),
						explanation: z.string().nullish(),
					}),
				},
			},
			description: "SQL query generated successfully",
		},
		403: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
						upgrade_url: z.string().optional(),
					}),
				},
			},
			description: "Pro plan required or access denied",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Database not found",
		},
		500: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Query generation failed",
		},
		503: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "AI service not configured",
		},
	},
});

dbRoutes.openapi(generateOrgQueryRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const apiKey = process.env.LLM_GATEWAY_API_KEY;
	if (!apiKey) {
		throw new HTTPException(503, { message: "AI service not configured" });
	}

	const { orgId, databaseId } = c.req.param();
	const { prompt } = c.req.valid("json");

	const { organizationId, organizationPlan } = await verifyOrgDatabaseAccess(
		user.id,
		orgId,
		databaseId,
	);

	// Check Pro plan requirement
	if (!isPaidPlan(organizationPlan)) {
		return c.json(
			{
				message:
					"Pro plan required. AI query generation requires a Pro plan. Please upgrade to use this feature.",
				upgrade_url: `/dashboard/${organizationId}/settings/billing`,
			},
			403,
		);
	}

	try {
		// Fetch database schema
		const schema = await fetchDatabaseSchema(databaseId);

		// Build system prompt with schema
		const systemPrompt = buildSqlGenerationPrompt(schema);

		// Call LLM Gateway
		const response = await fetch(
			`${LLM_GATEWAY_BASE_URL}/v1/chat/completions`,
			{
				method: "POST",
				headers: {
					Authorization: `Bearer ${apiKey}`,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({
					model: LLM_DEFAULT_MODEL,
					messages: [
						{ role: "system", content: systemPrompt },
						{ role: "user", content: prompt },
					],
					temperature: 0.1,
					max_tokens: 1000,
				}),
			},
		);

		if (!response.ok) {
			const errorText = await response.text();
			logger.error("LLM Gateway request failed", {
				status: response.status,
				error: errorText,
			});
			throw new HTTPException(500, {
				message: "Failed to generate query",
			});
		}

		const responseData = (await response.json()) as {
			choices?: { message?: { content?: string } }[];
			model?: string;
			usage?: {
				prompt_tokens?: number;
				completion_tokens?: number;
				cost_usd_total?: number;
			};
		};

		// Log AI usage for billing (no projectId for org-level queries)
		const aiCost = responseData?.usage?.cost_usd_total;
		try {
			await db.insert(tables.internalUsageLog).values({
				organizationId,
				projectId: null,
				userId: user.id,
				kind: InternalUsageKind.AI_SQL,
				model: responseData?.model ?? LLM_DEFAULT_MODEL,
				inputTokens: responseData?.usage?.prompt_tokens,
				outputTokens: responseData?.usage?.completion_tokens,
				price: aiCost !== undefined && aiCost !== null ? String(aiCost) : null,
				metadata: {
					promptLength: prompt.length,
					schemaTablesCount: schema.length,
				},
			});
		} catch (logError) {
			logger.warn("Failed to log AI usage", {
				organizationId,
				error: logError instanceof Error ? logError.message : String(logError),
			});
		}

		// Extract and parse the generated SQL
		const generatedContent = responseData.choices?.[0]?.message?.content ?? "";
		const { query, explanation } = parseSqlResponse(generatedContent);

		return c.json({ query, explanation: explanation ?? null }, 200);
	} catch (error) {
		if (error instanceof HTTPException) {
			throw error;
		}
		logger.error("Failed to generate SQL query", {
			organizationId,
			databaseId,
			error: error instanceof Error ? error.message : String(error),
		});
		throw new HTTPException(500, {
			message:
				error instanceof Error ? error.message : "Failed to generate query",
		});
	}
});

// Query insights endpoint
const getInsightsRoute = createRoute({
	method: "get",
	path: "/org/{orgId}/db/{databaseId}/insights",
	request: {
		params: z.object({
			orgId: z.string(),
			databaseId: z.string(),
		}),
		query: z.object({
			timeRange: z.enum(["24h", "7d", "30d"]).optional(),
			sortBy: z
				.enum(["calls", "duration", "rowsRead", "rowsWritten"])
				.optional(),
			limit: z.string().optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						summary: z.object({
							totalQueries: z.number(),
							uniqueQueries: z.number(),
							totalDurationMs: z.number(),
							totalRowsRead: z.number(),
							totalRowsWritten: z.number(),
						}),
						topQueries: z.array(
							z.object({
								queryHash: z.string(),
								queryText: z.string(),
								queryType: z.string(),
								totalCalls: z.number(),
								totalDurationMs: z.number(),
								avgDurationMs: z.number(),
								totalRowsRead: z.number(),
								totalRowsWritten: z.number(),
							}),
						),
						timeRange: z.string(),
					}),
				},
			},
			description: "Query insights for database",
		},
		403: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
						upgrade_url: z.string().optional(),
					}),
				},
			},
			description: "Pro plan required or access denied",
		},
	},
});

dbRoutes.openapi(getInsightsRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { orgId, databaseId } = c.req.param();
	const {
		timeRange = "24h",
		sortBy = "duration",
		limit: limitStr,
	} = c.req.valid("query");

	const { organizationId, organizationPlan } = await verifyOrgDatabaseAccess(
		user.id,
		orgId,
		databaseId,
	);

	// Check Pro plan requirement
	if (!isPaidPlan(organizationPlan)) {
		return c.json(
			{
				message:
					"Pro plan required. Query insights requires a Pro plan. Please upgrade to use this feature.",
				upgrade_url: `/dashboard/${organizationId}/settings/billing`,
			},
			403,
		);
	}

	const limit = Math.min(Math.max(1, parseInt(limitStr ?? "50", 10)), 100);

	// Calculate the time cutoff based on timeRange
	const now = new Date();
	let cutoffDate: Date;
	switch (timeRange) {
		case "7d":
			cutoffDate = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
			break;
		case "30d":
			cutoffDate = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
			break;
		case "24h":
		default:
			cutoffDate = new Date(now.getTime() - 24 * 60 * 60 * 1000);
			break;
	}

	// Query the aggregated insights
	const aggregates = await db.query.queryInsightsAggregate.findMany({
		where: {
			databaseId,
			periodStart: { gte: cutoffDate },
		},
	});

	// Group and aggregate by queryHash
	const queryMap = new Map<
		string,
		{
			queryHash: string;
			queryText: string;
			queryType: string;
			totalCalls: number;
			totalDurationMs: number;
			maxDurationMs: number;
			totalRowsRead: number;
			totalRowsWritten: number;
		}
	>();

	for (const agg of aggregates) {
		const existing = queryMap.get(agg.queryHash);
		if (existing) {
			existing.totalCalls += agg.totalCalls;
			existing.totalDurationMs += agg.totalDurationMs;
			existing.maxDurationMs = Math.max(
				existing.maxDurationMs,
				agg.maxDurationMs,
			);
			existing.totalRowsRead += agg.totalRowsRead;
			existing.totalRowsWritten += agg.totalRowsWritten;
		} else {
			queryMap.set(agg.queryHash, {
				queryHash: agg.queryHash,
				queryText: agg.queryText,
				queryType: agg.queryType,
				totalCalls: agg.totalCalls,
				totalDurationMs: agg.totalDurationMs,
				maxDurationMs: agg.maxDurationMs,
				totalRowsRead: agg.totalRowsRead,
				totalRowsWritten: agg.totalRowsWritten,
			});
		}
	}

	// Convert to array and calculate averages
	const queries = Array.from(queryMap.values()).map((q) => ({
		...q,
		avgDurationMs: q.totalCalls > 0 ? q.totalDurationMs / q.totalCalls : 0,
	}));

	// Sort based on sortBy parameter
	queries.sort((a, b) => {
		switch (sortBy) {
			case "calls":
				return b.totalCalls - a.totalCalls;
			case "rowsRead":
				return b.totalRowsRead - a.totalRowsRead;
			case "rowsWritten":
				return b.totalRowsWritten - a.totalRowsWritten;
			case "duration":
			default:
				return b.totalDurationMs - a.totalDurationMs;
		}
	});

	// Calculate summary
	const summary = {
		totalQueries: queries.reduce((sum, q) => sum + q.totalCalls, 0),
		uniqueQueries: queries.length,
		totalDurationMs: queries.reduce((sum, q) => sum + q.totalDurationMs, 0),
		totalRowsRead: queries.reduce((sum, q) => sum + q.totalRowsRead, 0),
		totalRowsWritten: queries.reduce((sum, q) => sum + q.totalRowsWritten, 0),
	};

	// Return top queries based on limit
	const topQueries = queries.slice(0, limit).map((q) => ({
		queryHash: q.queryHash,
		queryText: q.queryText,
		queryType: q.queryType,
		totalCalls: q.totalCalls,
		totalDurationMs: q.totalDurationMs,
		avgDurationMs: q.avgDurationMs,
		totalRowsRead: q.totalRowsRead,
		totalRowsWritten: q.totalRowsWritten,
	}));

	return c.json(
		{
			summary,
			topQueries,
			timeRange,
		},
		200,
	);
});

// Query detail endpoint
const getQueryDetailRoute = createRoute({
	method: "get",
	path: "/org/{orgId}/db/{databaseId}/insights/query/{queryHash}",
	request: {
		params: z.object({
			orgId: z.string(),
			databaseId: z.string(),
			queryHash: z.string(),
		}),
		query: z.object({
			timeRange: z.enum(["24h", "7d", "30d"]).optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						query: z.object({
							queryHash: z.string(),
							queryText: z.string(),
							queryType: z.string(),
							totalCalls: z.number(),
							totalDurationMs: z.number(),
							avgDurationMs: z.number(),
							maxDurationMs: z.number(),
							totalRowsRead: z.number(),
							totalRowsWritten: z.number(),
						}),
						planSamples: z.array(
							z.object({
								id: z.string(),
								createdAt: z.string(),
								queryPlan: z.string(),
								durationMs: z.number(),
								rowsRead: z.number(),
								rowsWritten: z.number(),
							}),
						),
						timeRange: z.string(),
					}),
				},
			},
			description: "Query detail with plan samples",
		},
		403: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
						upgrade_url: z.string().optional(),
					}),
				},
			},
			description: "Pro plan required or access denied",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Query not found",
		},
	},
});

dbRoutes.openapi(getQueryDetailRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { orgId, databaseId, queryHash } = c.req.param();
	const { timeRange = "24h" } = c.req.valid("query");

	const { organizationId, organizationPlan } = await verifyOrgDatabaseAccess(
		user.id,
		orgId,
		databaseId,
	);

	// Check Pro plan requirement
	if (!isPaidPlan(organizationPlan)) {
		return c.json(
			{
				message:
					"Pro plan required. Query insights requires a Pro plan. Please upgrade to use this feature.",
				upgrade_url: `/dashboard/${organizationId}/settings/billing`,
			},
			403,
		);
	}

	// Calculate the time cutoff based on timeRange
	const now = new Date();
	let cutoffDate: Date;
	switch (timeRange) {
		case "7d":
			cutoffDate = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
			break;
		case "30d":
			cutoffDate = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
			break;
		case "24h":
		default:
			cutoffDate = new Date(now.getTime() - 24 * 60 * 60 * 1000);
			break;
	}

	// Query the aggregated insights for this specific query hash
	const aggregates = await db.query.queryInsightsAggregate.findMany({
		where: {
			databaseId,
			queryHash,
			periodStart: { gte: cutoffDate },
		},
	});

	if (aggregates.length === 0) {
		throw new HTTPException(404, { message: "Query not found" });
	}

	// Aggregate the data
	let totalCalls = 0;
	let totalDurationMs = 0;
	let maxDurationMs = 0;
	let totalRowsRead = 0;
	let totalRowsWritten = 0;
	let queryText = "";
	let queryType = "";

	for (const agg of aggregates) {
		totalCalls += agg.totalCalls;
		totalDurationMs += agg.totalDurationMs;
		maxDurationMs = Math.max(maxDurationMs, agg.maxDurationMs);
		totalRowsRead += agg.totalRowsRead;
		totalRowsWritten += agg.totalRowsWritten;
		queryText = agg.queryText;
		queryType = agg.queryType;
	}

	const avgDurationMs = totalCalls > 0 ? totalDurationMs / totalCalls : 0;

	// Get plan samples for this query
	const planSamples = await db.query.queryPlanSample.findMany({
		where: {
			databaseId,
			queryHash,
			createdAt: { gte: cutoffDate },
		},
		orderBy: (sample, { desc }) => [desc(sample.createdAt)],
		limit: 50,
	});

	return c.json(
		{
			query: {
				queryHash,
				queryText,
				queryType,
				totalCalls,
				totalDurationMs,
				avgDurationMs,
				maxDurationMs,
				totalRowsRead,
				totalRowsWritten,
			},
			planSamples: planSamples.map((sample) => ({
				id: sample.id,
				createdAt: sample.createdAt.toISOString(),
				queryPlan: sample.queryPlan,
				durationMs: sample.durationMs,
				rowsRead: sample.rowsRead,
				rowsWritten: sample.rowsWritten,
			})),
			timeRange,
		},
		200,
	);
});

// Reset (drop all tables of) an org database
const resetOrgDatabaseRoute = createRoute({
	method: "post",
	path: "/org/{orgId}/db/{databaseId}/reset",
	request: {
		params: z.object({
			orgId: z.string(),
			databaseId: z.string(),
		}),
		body: {
			content: {
				"application/json": {
					schema: resetConfirmationSchema,
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: resetResponseSchema,
				},
			},
			description: "Database reset successfully",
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
			description: "Database not found",
		},
	},
});

dbRoutes.openapi(resetOrgDatabaseRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { orgId, databaseId } = c.req.param();

	const { organizationRole } = await verifyOrgDatabaseAccess(
		user.id,
		orgId,
		databaseId,
	);

	if (!canManageOrganization(organizationRole)) {
		throw new HTTPException(403, {
			message:
				"You must be an owner or admin of this organization to reset the database",
		});
	}

	const { droppedTables } = await resetDatabase(databaseId);

	return c.json({ success: true, droppedTables }, 200);
});

type DbTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

// Projects that still bind a database through ploy.yaml (`db` or `auth`).
// Soft-deleted projects are skipped: the builder purges them and their bindings.
async function findActiveDatabaseBindings(
	tx: DbTransaction,
	databaseId: string,
): Promise<
	{
		projectId: string;
		projectName: string;
		bindingName: string;
		kind: "db" | "auth";
	}[]
> {
	const databaseBindings = await tx.query.projectDatabaseBinding.findMany({
		where: { databaseId },
		with: { project: true },
	});
	const authBindings = await tx.query.projectAuthBinding.findMany({
		where: { databaseId },
		with: { project: true },
	});

	return [
		...databaseBindings.map((binding) => ({ binding, kind: "db" as const })),
		...authBindings.map((binding) => ({ binding, kind: "auth" as const })),
	].flatMap(({ binding, kind }) =>
		binding.project && binding.project.status !== ProjectStatus.DELETED
			? [
					{
						projectId: binding.project.id,
						projectName: binding.project.name,
						bindingName: binding.bindingName,
						kind,
					},
				]
			: [],
	);
}

// Turso database deletes usually finish within seconds.
const DATABASE_STORAGE_DELETE_TIMEOUT_MS = 60_000;

const deleteOrgDatabaseRoute = createRoute({
	method: "delete",
	path: "/org/{orgId}/db/{databaseId}",
	request: {
		params: z.object({
			orgId: z.string(),
			databaseId: z.string(),
		}),
		body: {
			content: {
				"application/json": {
					schema: resetConfirmationSchema,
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
						id: z.string(),
						name: z.string(),
					}),
				},
			},
			description: "Database and its storage deleted",
		},
		403: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Only organization owners and admins can delete databases",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Database not found",
		},
		409: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "A project still binds the database",
		},
		502: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description:
				"Dropping the storage failed; the database stays marked for deletion, retry",
		},
	},
});

dbRoutes.openapi(deleteOrgDatabaseRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { orgId, databaseId } = c.req.param();

	const { organizationRole, databaseName } = await verifyOrgDatabaseAccess(
		user.id,
		orgId,
		databaseId,
	);

	if (!canManageOrganization(organizationRole)) {
		throw new HTTPException(403, {
			message:
				"You must be an owner or admin of this organization to delete a database",
		});
	}

	await db.transaction(async (tx) => {
		// Lock the row first. A deploy that binds the database meanwhile waits
		// on this lock (foreign key check), so the binding check cannot go stale.
		const [locked] = await tx
			.select({ id: tables.database.id })
			.from(tables.database)
			.where(
				and(
					eq(tables.database.id, databaseId),
					eq(tables.database.organizationId, orgId),
				),
			)
			.for("update");
		if (!locked) {
			throw new HTTPException(404, {
				message: "Database not found in this organization",
			});
		}

		const bindings = await findActiveDatabaseBindings(tx, databaseId);
		if (bindings.length > 0) {
			const usedBy = bindings
				.map(
					(binding) =>
						`${binding.projectName} (${binding.projectId}) as ${binding.kind} binding ${binding.bindingName}`,
				)
				.join(", ");
			throw new HTTPException(409, {
				message: `Database is still bound to ${usedBy}. Remove the binding from ploy.yaml and redeploy, or delete the project, first.`,
			});
		}

		// Once committed, placement resolution (DB service, builder) refuses the
		// database, so nothing recreates its storage while it is dropped.
		await tx
			.update(tables.database)
			.set({ deletingAt: new Date() })
			.where(eq(tables.database.id, databaseId));
	});

	// Storage before the row: if the drop fails, the marked row stays and the
	// delete can be retried; the other order could orphan storage nothing
	// points to anymore. The DB service resolves the namespace from the row.
	try {
		await deleteDatabaseStorage(databaseId, {
			timeout: DATABASE_STORAGE_DELETE_TIMEOUT_MS,
		});
	} catch (error) {
		logger.error("Failed to drop database storage", {
			databaseId,
			organizationId: orgId,
			error: error instanceof Error ? error.message : String(error),
		});
		throw new HTTPException(502, {
			message:
				"Could not delete the database storage. The database is marked for deletion and can no longer be used; retry the delete.",
		});
	}
	await db.delete(tables.database).where(eq(tables.database.id, databaseId));

	logger.info("Deleted database", {
		databaseId,
		databaseName,
		organizationId: orgId,
		userId: user.id,
	});

	return c.json(
		{ message: "Database deleted", id: databaseId, name: databaseName },
		200,
	);
});

export default dbRoutes;

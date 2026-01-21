/**
 * OpenAPI document generator from route definitions.
 */

import { zodToJsonSchema } from "zod-to-json-schema";

import type { RouteDefinition, OpenAPIConfig } from "@/types.js";

/**
 * OpenAPI 3.1 document structure (simplified).
 */
export interface OpenAPIDocument {
	openapi: string;
	info: {
		title: string;
		version: string;
		description?: string;
	};
	servers?: Array<{ url: string; description?: string }>;
	paths: Record<string, Record<string, PathOperation>>;
}

/**
 * OpenAPI path operation.
 */
export interface PathOperation {
	summary?: string;
	description?: string;
	tags?: string[];
	parameters?: Parameter[];
	requestBody?: RequestBody;
	responses: Record<string, ResponseObject>;
}

/**
 * OpenAPI parameter.
 */
export interface Parameter {
	name: string;
	in: "path" | "query" | "header" | "cookie";
	required: boolean;
	schema: unknown;
	description?: string;
}

/**
 * OpenAPI request body.
 */
export interface RequestBody {
	required: boolean;
	content: {
		"application/json": {
			schema: unknown;
		};
	};
}

/**
 * OpenAPI response object.
 */
export interface ResponseObject {
	description: string;
	content?: {
		"application/json": {
			schema: unknown;
		};
	};
}

/**
 * Convert route path to OpenAPI path format.
 * E.g., "/users/:id" -> "/users/{id}"
 */
function convertPathToOpenAPI(path: string): string {
	return path.replace(/:([^/]+)/g, "{$1}");
}

/**
 * Extract parameter names from a path pattern.
 */
function extractPathParams(path: string): string[] {
	const matches = path.match(/:([^/]+)/g);
	return matches ? matches.map((m) => m.slice(1)) : [];
}

/**
 * Generate path parameters from route definition.
 */
function generatePathParameters(
	path: string,
	_paramsSchema: unknown,
): Parameter[] {
	const paramNames = extractPathParams(path);
	const parameters: Parameter[] = [];

	for (const name of paramNames) {
		parameters.push({
			name,
			in: "path",
			required: true,
			schema: { type: "string" },
		});
	}

	return parameters;
}

/**
 * Generate query parameters from Zod schema.
 */
function generateQueryParameters(querySchema: unknown): Parameter[] {
	if (!querySchema) {
		return [];
	}

	try {
		const jsonSchema = zodToJsonSchema(querySchema as any, {
			target: "openApi3",
		});

		if (
			typeof jsonSchema === "object" &&
			jsonSchema !== null &&
			"properties" in jsonSchema &&
			typeof jsonSchema.properties === "object"
		) {
			const required =
				"required" in jsonSchema && Array.isArray(jsonSchema.required)
					? jsonSchema.required
					: [];

			return Object.entries(
				jsonSchema.properties as Record<string, unknown>,
			).map(([name, schema]) => ({
				name,
				in: "query" as const,
				required: required.includes(name),
				schema,
			}));
		}
	} catch {
		// If schema conversion fails, return empty array
	}

	return [];
}

/**
 * Generate OpenAPI document from route definitions.
 */
export function generateOpenAPIDocument(
	routes: RouteDefinition[],
	config: OpenAPIConfig,
): OpenAPIDocument {
	const paths: Record<string, Record<string, PathOperation>> = {};

	for (const route of routes) {
		const openApiPath = convertPathToOpenAPI(route.path);

		if (!paths[openApiPath]) {
			paths[openApiPath] = {};
		}

		const { config: routeConfig } = route;

		// Build parameters
		const parameters: Parameter[] = [
			...generatePathParameters(route.path, routeConfig.params),
			...generateQueryParameters(routeConfig.query),
		];

		// Build operation
		const operation: PathOperation = {
			summary: routeConfig.summary,
			description: routeConfig.description,
			tags: routeConfig.tags,
			parameters: parameters.length > 0 ? parameters : undefined,
			responses: {
				"200": {
					description: "Successful response",
					content: routeConfig.response
						? {
								"application/json": {
									// Cast to any for zod v4 compatibility with zod-to-json-schema
									schema: zodToJsonSchema(routeConfig.response as any, {
										target: "openApi3",
									}),
								},
							}
						: undefined,
				},
				"400": {
					description: "Bad request - validation error",
				},
				"404": {
					description: "Not found",
				},
				"500": {
					description: "Internal server error",
				},
			},
		};

		// Add request body for POST/PUT/PATCH
		if (routeConfig.body && ["POST", "PUT", "PATCH"].includes(route.method)) {
			operation.requestBody = {
				required: true,
				content: {
					"application/json": {
						// Cast to any for zod v4 compatibility with zod-to-json-schema
						schema: zodToJsonSchema(routeConfig.body as any, {
							target: "openApi3",
						}),
					},
				},
			};
		}

		paths[openApiPath][route.method.toLowerCase()] = operation;
	}

	return {
		openapi: "3.1.0",
		info: config.info,
		servers: config.servers,
		paths,
	};
}

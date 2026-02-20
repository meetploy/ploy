/**
 * OpenAPI document generator from route definitions.
 */

import { z } from "zod";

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
		const jsonSchema = z.toJSONSchema(querySchema as z.ZodType, {
			target: "openapi-3.0",
		});

		if (typeof jsonSchema === "object" && "properties" in jsonSchema) {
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
 * Typed route config shape for OpenAPI generation.
 */
interface SafeRouteConfig {
	params?: z.ZodType;
	query?: z.ZodType;
	body?: z.ZodType;
	response: z.ZodType;
	summary?: string;
	description?: string;
	tags?: string[];
}

/**
 * Typed route shape for OpenAPI generation.
 */
interface SafeRoute {
	method: string;
	path: string;
	config: SafeRouteConfig;
}

/**
 * Typed OpenAPI config shape.
 */
interface SafeOpenAPIConfig {
	path: string;
	info: {
		title: string;
		version: string;
		description?: string;
	};
	servers?: Array<{ url: string; description?: string }>;
}

/**
 * Generate OpenAPI document from route definitions.
 */
export function generateOpenAPIDocument(
	routes: RouteDefinition[],
	config: OpenAPIConfig,
): OpenAPIDocument {
	const paths: Record<string, Record<string, PathOperation>> = {};
	const safeConfig = config as unknown as SafeOpenAPIConfig;

	for (const route of routes as unknown as SafeRoute[]) {
		const openApiPath = convertPathToOpenAPI(route.path);

		if (!(openApiPath in paths)) {
			paths[openApiPath] = {};
		}

		const routeConfig: SafeRouteConfig = route.config;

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
					content: {
						"application/json": {
							schema: z.toJSONSchema(routeConfig.response, {
								target: "openapi-3.0",
							}),
						},
					},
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
						schema: z.toJSONSchema(routeConfig.body, {
							target: "openapi-3.0",
						}),
					},
				},
			};
		}

		paths[openApiPath][route.method.toLowerCase()] = operation;
	}

	return {
		openapi: "3.1.0",
		info: safeConfig.info,
		servers: safeConfig.servers,
		paths,
	};
}

import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { redisClient } from "@meetploy/cache";
import { db, ProjectStatus } from "@meetploy/db";

import type { ServerTypes } from "@/vars.js";

const cacheRoutes = new OpenAPIHono<ServerTypes>();

/**
 * Cache entries live in Redis under the `${organizationId}:${cacheName}:${key}`
 * namespace (see apps/broker/src/routes/cache.ts). The keyspace is shared and
 * potentially huge, so we never enumerate it — the dashboard does point lookups
 * by key (O(1)) and reports the remaining TTL.
 */
function makeRedisKey(
	organizationId: string,
	cacheName: string,
	key: string,
): string {
	return `${organizationId}:${cacheName}:${key}`;
}

async function lookupCacheEntry(
	organizationId: string,
	cacheName: string,
	key: string,
): Promise<{ key: string; value: string | null; ttl: number | null }> {
	const redisKey = makeRedisKey(organizationId, cacheName, key);
	const value = await redisClient.get(redisKey);
	if (value === null) {
		return { key, value: null, ttl: null };
	}
	// TTL: -1 = no expiry, -2 = missing (raced with expiry), >=0 = seconds left.
	const ttlRaw = await redisClient.ttl(redisKey);
	return { key, value, ttl: ttlRaw < 0 ? null : ttlRaw };
}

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

const entrySchema = z.object({
	key: z.string(),
	value: z.string().nullable(),
	ttl: z.number().nullable(),
});

const messageSchema = z.object({ message: z.string() });

// ============================================================================
// Organization-level cache routes
// ============================================================================

// List cache resources for an organization
const listOrgCachesRoute = createRoute({
	method: "get",
	path: "/org/{orgId}/caches",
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
						caches: z.array(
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
			description: "List of cache resources for the organization",
		},
		401: {
			content: { "application/json": { schema: messageSchema } },
			description: "Unauthorized",
		},
		403: {
			content: { "application/json": { schema: messageSchema } },
			description: "Access denied to organization",
		},
	},
});

cacheRoutes.openapi(listOrgCachesRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { orgId } = c.req.param();

	await verifyOrgAccess(user.id, orgId);

	const caches = await db.query.cache.findMany({
		where: {
			organizationId: orgId,
		},
		with: {
			bindings: true,
		},
	});

	return c.json(
		{
			caches: caches.map((cache) => ({
				id: cache.id,
				name: cache.name,
				createdAt: cache.createdAt.toISOString(),
				updatedAt: cache.updatedAt.toISOString(),
				bindingsCount: cache.bindings?.length ?? 0,
			})),
		},
		200,
	);
});

// Look up a single cache entry by key for an org-level cache resource
const lookupOrgCacheEntryRoute = createRoute({
	method: "get",
	path: "/org/{orgId}/caches/{cacheId}/entry",
	request: {
		params: z.object({
			orgId: z.string(),
			cacheId: z.string(),
		}),
		query: z.object({
			key: z.string(),
		}),
	},
	responses: {
		200: {
			content: { "application/json": { schema: entrySchema } },
			description:
				"Cache entry value and remaining TTL (value null if missing)",
		},
		401: {
			content: { "application/json": { schema: messageSchema } },
			description: "Unauthorized",
		},
		403: {
			content: { "application/json": { schema: messageSchema } },
			description: "Access denied to organization",
		},
		404: {
			content: { "application/json": { schema: messageSchema } },
			description: "Cache resource not found",
		},
	},
});

cacheRoutes.openapi(lookupOrgCacheEntryRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { orgId, cacheId } = c.req.param();
	const { key } = c.req.valid("query");

	await verifyOrgAccess(user.id, orgId);

	const cacheResource = await db.query.cache.findFirst({
		where: {
			id: cacheId,
			organizationId: orgId,
		},
	});

	if (!cacheResource) {
		throw new HTTPException(404, {
			message: "Cache resource not found in this organization",
		});
	}

	const entry = await lookupCacheEntry(orgId, cacheResource.name, key);
	return c.json(entry, 200);
});

// ============================================================================
// Project-level cache routes
// ============================================================================

// List cache bindings for a project
const listCacheBindingsRoute = createRoute({
	method: "get",
	path: "/{id}/cache-bindings",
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
								cacheId: z.string(),
								cacheName: z.string(),
							}),
						),
					}),
				},
			},
			description: "List of cache bindings for the project",
		},
		401: {
			content: { "application/json": { schema: messageSchema } },
			description: "Unauthorized",
		},
		404: {
			content: { "application/json": { schema: messageSchema } },
			description: "Project not found",
		},
	},
});

cacheRoutes.openapi(listCacheBindingsRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { id } = c.req.param();

	await verifyProjectAccess(user.id, id);

	const bindings = await db.query.projectCacheBinding.findMany({
		where: {
			projectId: id,
		},
		with: {
			cache: true,
		},
	});

	return c.json(
		{
			bindings: bindings.map((b) => ({
				id: b.id,
				bindingName: b.bindingName,
				cacheId: b.cacheId,
				cacheName: b.cache?.name ?? "unknown",
			})),
		},
		200,
	);
});

// Look up a single cache entry by key for a project-bound cache resource
const lookupCacheEntryRoute = createRoute({
	method: "get",
	path: "/{id}/caches/{cacheId}/entry",
	request: {
		params: z.object({
			id: z.string(),
			cacheId: z.string(),
		}),
		query: z.object({
			key: z.string(),
		}),
	},
	responses: {
		200: {
			content: { "application/json": { schema: entrySchema } },
			description:
				"Cache entry value and remaining TTL (value null if missing)",
		},
		401: {
			content: { "application/json": { schema: messageSchema } },
			description: "Unauthorized",
		},
		404: {
			content: { "application/json": { schema: messageSchema } },
			description: "Project or cache binding not found",
		},
	},
});

cacheRoutes.openapi(lookupCacheEntryRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { id, cacheId } = c.req.param();
	const { key } = c.req.valid("query");

	const { organizationId } = await verifyProjectAccess(user.id, id);

	const binding = await db.query.projectCacheBinding.findFirst({
		where: {
			projectId: id,
			cacheId,
		},
		with: {
			cache: true,
		},
	});

	if (!binding || !binding.cache) {
		throw new HTTPException(404, {
			message: "Cache binding not found for this project",
		});
	}

	const entry = await lookupCacheEntry(organizationId, binding.cache.name, key);
	return c.json(entry, 200);
});

export default cacheRoutes;

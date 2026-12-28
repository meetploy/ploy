import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { redisClient } from "@meetploy/cache";
import { and, db, eq, ProjectStatus, tables } from "@meetploy/db";
import { logger } from "@meetploy/logger";
import {
	canManageOrganization,
	REMOVE_CACHE_ENTRIES_SCRIPT,
} from "@meetploy/shared";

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

// ============================================================================
// Delete an organization cache
// ============================================================================

type DbTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

// Locks the cache row and refuses it while a live project binds it. Bindings
// of soft-deleted projects are skipped: the builder purges them.
async function lockUnboundCache(
	tx: DbTransaction,
	orgId: string,
	cacheId: string,
): Promise<string> {
	const [locked] = await tx
		.select({ id: tables.cache.id, name: tables.cache.name })
		.from(tables.cache)
		.where(
			and(eq(tables.cache.id, cacheId), eq(tables.cache.organizationId, orgId)),
		)
		.for("update");
	if (!locked) {
		throw new HTTPException(404, {
			message: "Cache resource not found in this organization",
		});
	}

	const bindings = await tx.query.projectCacheBinding.findMany({
		where: { cacheId },
		with: { project: true },
	});
	const usedBy = bindings.flatMap((binding) =>
		binding.project && binding.project.status !== ProjectStatus.DELETED
			? [
					`${binding.project.name} (${binding.project.id}) as cache binding ${binding.bindingName}`,
				]
			: [],
	);
	if (usedBy.length > 0) {
		throw new HTTPException(409, {
			message: `Cache is still bound to ${usedBy.join(", ")}. Remove the binding from ploy.yaml and redeploy, or delete the project, first.`,
		});
	}

	return locked.name;
}

function escapeRedisGlob(value: string): string {
	return value.replace(/[*?[\]\\]/g, "\\$&");
}

// Removes every entry of the cache and returns how many were deleted.
async function purgeCacheEntries(
	organizationId: string,
	cacheName: string,
): Promise<number> {
	const stream = redisClient.scanStream({
		match: `${escapeRedisGlob(organizationId)}:${escapeRedisGlob(cacheName)}:*`,
		count: 1000,
	});
	let deleted = 0;
	for await (const keys of stream as AsyncIterable<string[]>) {
		if (keys.length > 0) {
			deleted += Number(
				await redisClient.eval(
					REMOVE_CACHE_ENTRIES_SCRIPT,
					keys.length,
					...keys,
					organizationId,
				),
			);
		}
	}
	return deleted;
}

const deleteOrgCacheRoute = createRoute({
	method: "delete",
	path: "/org/{orgId}/caches/{cacheId}",
	request: {
		params: z.object({
			orgId: z.string(),
			cacheId: z.string(),
		}),
		body: {
			content: {
				"application/json": {
					schema: z.object({ confirm: z.literal("DELETE") }),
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
			description: "Cache and its entries deleted",
		},
		401: {
			content: { "application/json": { schema: messageSchema } },
			description: "Unauthorized",
		},
		403: {
			content: { "application/json": { schema: messageSchema } },
			description: "Only organization owners and admins can delete caches",
		},
		404: {
			content: { "application/json": { schema: messageSchema } },
			description: "Cache resource not found",
		},
		409: {
			content: { "application/json": { schema: messageSchema } },
			description: "A project still binds the cache",
		},
		502: {
			content: { "application/json": { schema: messageSchema } },
			description: "Removing the entries failed; the cache is kept, retry",
		},
	},
});

cacheRoutes.openapi(deleteOrgCacheRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { orgId, cacheId } = c.req.param();

	const membership = await db.query.userOrganization.findFirst({
		where: { userId: user.id, organizationId: orgId },
	});
	if (!membership) {
		throw new HTTPException(403, {
			message: "You do not have access to this organization",
		});
	}
	if (!canManageOrganization(membership.role)) {
		throw new HTTPException(403, {
			message:
				"You must be an owner or admin of this organization to delete a cache",
		});
	}

	const cacheName = await db.transaction((tx) =>
		lockUnboundCache(tx, orgId, cacheId),
	);

	// Entries before the row: if the purge fails the cache stays and the delete
	// can be retried; the other order could leave entries behind that a new
	// cache with the same name would read.
	let purgedEntries: number;
	try {
		purgedEntries = await purgeCacheEntries(orgId, cacheName);
	} catch (error) {
		logger.error("Failed to purge cache entries", {
			cacheId,
			organizationId: orgId,
			error: error instanceof Error ? error.message : String(error),
		});
		throw new HTTPException(502, {
			message:
				"Could not delete the cache entries. The cache was kept; retry the delete.",
		});
	}

	// A deploy may have bound the cache while the entries were purged.
	await db.transaction(async (tx) => {
		await lockUnboundCache(tx, orgId, cacheId);
		await tx.delete(tables.cache).where(eq(tables.cache.id, cacheId));
	});

	logger.info("Deleted cache", {
		cacheId,
		cacheName,
		organizationId: orgId,
		userId: user.id,
		purgedEntries,
	});

	return c.json(
		{ message: "Cache deleted", id: cacheId, name: cacheName },
		200,
	);
});

export default cacheRoutes;

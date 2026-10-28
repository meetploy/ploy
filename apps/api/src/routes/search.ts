import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { db } from "@meetploy/db";
import { searchResources } from "@meetploy/mcp";
import { SEARCH_RESOURCE_KINDS } from "@meetploy/shared";

import type { ServerTypes } from "@/vars.js";

export const search = new OpenAPIHono<ServerTypes>();

const searchResultSchema = z.object({
	kind: z.enum(SEARCH_RESOURCE_KINDS),
	id: z.string(),
	name: z.string(),
	description: z.string().nullable(),
	organizationId: z.string(),
	organizationName: z.string(),
	projectId: z.string().nullable(),
	projectName: z.string().nullable(),
	path: z.string(),
	matchedBy: z.enum(["id", "name"]),
});

const searchRoute = createRoute({
	method: "get",
	path: "/",
	request: {
		query: z.object({
			q: z.string().min(1).max(200),
			organizationId: z.string().optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						results: z.array(searchResultSchema),
					}),
				},
			},
			description:
				"Resources matching the query across the caller's organizations",
		},
	},
});

search.openapi(searchRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { q, organizationId } = c.req.valid("query");

	const memberships = await db.query.userOrganization.findMany({
		where: { userId: user.id },
		columns: { organizationId: true },
	});
	const organizationIds = memberships.map((m) => m.organizationId);

	const results = await searchResources({
		db,
		query: q,
		organizationIds,
		organizationId:
			organizationId && organizationIds.includes(organizationId)
				? organizationId
				: null,
	});

	return c.json({ results });
});

export default search;

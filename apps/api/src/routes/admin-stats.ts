import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { z } from "zod";

import { adminMiddleware } from "@/middleware/admin.js";

import { getWorkerProcessToggles } from "@meetploy/cache";
import { db, sql, tables } from "@meetploy/db";

import type { ServerTypes } from "@/vars.js";

export const adminStats = new OpenAPIHono<ServerTypes>();

adminStats.use("/*", adminMiddleware);

const getStats = createRoute({
	method: "get",
	path: "/stats",
	request: {},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						organizations: z.number(),
						users: z.number(),
						projects: z.number(),
						deployments: z.number(),
						disabledProcesses: z.number(),
					}),
				},
			},
			description: "Instance-wide counters for the admin overview.",
		},
	},
});

adminStats.openapi(getStats, async (c) => {
	const [organizations, users, projects, deployments, toggles] =
		await Promise.all([
			db
				.select({ total: sql<number>`COUNT(*)`.mapWith(Number) })
				.from(tables.organization),
			db
				.select({ total: sql<number>`COUNT(*)`.mapWith(Number) })
				.from(tables.user),
			db
				.select({ total: sql<number>`COUNT(*)`.mapWith(Number) })
				.from(tables.project),
			db
				.select({ total: sql<number>`COUNT(*)`.mapWith(Number) })
				.from(tables.deployment),
			getWorkerProcessToggles(),
		]);

	return c.json({
		organizations: organizations[0]?.total ?? 0,
		users: users[0]?.total ?? 0,
		projects: projects[0]?.total ?? 0,
		deployments: deployments[0]?.total ?? 0,
		disabledProcesses: Object.values(toggles).filter((enabled) => !enabled)
			.length,
	});
});

export default adminStats;

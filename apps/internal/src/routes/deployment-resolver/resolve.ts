import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { z } from "zod";

import { resolveDeployment } from "@/services/deployment-resolver.js";

import { db, eq, tables } from "@ploy/db";
import { logger } from "@ploy/logger";

import type { ServerTypes } from "@/vars.js";

export const resolveRoutes = new OpenAPIHono<ServerTypes>();

const resolveDeploymentRoute = createRoute({
	method: "get",
	path: "/resolve",
	request: {
		query: z.object({
			url: z.string(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						projectId: z.string(),
						deploymentId: z.string(),
						projectKind: z.enum(["static", "dynamic"]),
						environmentVariables: z.record(z.string()).optional(),
					}),
				},
			},
			description: "Project ID and deployment ID resolved from deployment URL",
		},
	},
});

resolveRoutes.openapi(resolveDeploymentRoute, async (c) => {
	const { url } = c.req.valid("query");

	const result = await resolveDeployment(url);

	// If this was a custom domain request and it resolved successfully, verify the domain
	if (result.customDomainId) {
		try {
			// Check if the domain is already verified
			const customDomain = await db.query.customDomain.findFirst({
				where: { id: result.customDomainId },
			});

			if (customDomain && !customDomain.verified) {
				// Mark the custom domain as verified
				await db
					.update(tables.customDomain)
					.set({
						verified: true,
						verifiedAt: new Date(),
					})
					.where(eq(tables.customDomain.id, result.customDomainId));

				logger.info("Custom domain verified", {
					customDomainId: result.customDomainId,
					domain: customDomain.domain,
				});
			}
		} catch (error) {
			logger.error(
				"Failed to verify custom domain",
				error instanceof Error ? error : new Error(String(error)),
			);
		}
	}

	return c.json({
		projectId: result.projectId,
		deploymentId: result.deploymentId,
		projectKind: result.projectKind,
		environmentVariables: result.environmentVariables,
	});
});

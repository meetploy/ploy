import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { z } from "zod";

import { db } from "@meetploy/db";
import { logger } from "@meetploy/logger";

import type { ServerTypes } from "@/vars.js";

export const caddyRoutes = new OpenAPIHono<ServerTypes>();

const caddyVerifyRoute = createRoute({
	method: "get",
	path: "/caddy-verify",
	request: {
		query: z.object({
			domain: z.string(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						allowed: z.boolean(),
						domain: z.string(),
					}),
				},
			},
			description: "Domain is allowed for certificate issuance",
		},
		403: {
			content: {
				"application/json": {
					schema: z.object({
						allowed: z.boolean(),
						domain: z.string(),
						message: z.string(),
					}),
				},
			},
			description: "Domain is not allowed for certificate issuance",
		},
	},
});

caddyRoutes.openapi(caddyVerifyRoute, async (c) => {
	const { domain } = c.req.valid("query");

	logger.info("Caddy domain verification request", { domain });

	const customDomain = await db.query.customDomain.findFirst({
		where: { domain },
	});

	if (customDomain) {
		logger.info("Domain verified - custom domain exists", {
			domain,
			customDomainId: customDomain.id,
			projectId: customDomain.projectId,
		});

		return c.json(
			{
				allowed: true,
				domain,
			},
			200,
		);
	}

	logger.warn("Domain verification failed - custom domain not found", {
		domain,
	});

	return c.json(
		{
			allowed: false,
			domain,
			message: "Domain not found in custom domains",
		},
		403,
	);
});

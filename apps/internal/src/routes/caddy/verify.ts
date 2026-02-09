import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { z } from "zod";

import { caddyVerifyRegistry, loadPlugins } from "@meetploy/extensions";
import { logger } from "@meetploy/logger";

import type { ServerTypes } from "@/vars.js";

export const caddyRoutes = new OpenAPIHono<ServerTypes>();

// Track if we've initialized
let initialized = false;

async function ensureInitialized(): Promise<void> {
	if (initialized) {
		return;
	}

	// Load any private plugins (custom domains, org domains verification)
	await loadPlugins();

	initialized = true;
}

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

	await ensureInitialized();

	const result = await caddyVerifyRegistry.verify(domain);

	if (result.allowed) {
		logger.info("Domain verified", {
			domain,
		});

		return c.json(
			{
				allowed: true,
				domain,
			},
			200,
		);
	}

	logger.warn("Domain verification failed", {
		domain,
		message: result.message,
	});

	return c.json(
		{
			allowed: false,
			domain,
			message: result.message || "Domain not found",
		},
		403,
	);
});

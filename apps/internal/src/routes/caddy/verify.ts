import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { z } from "zod";

import { db, DnsManagementMode } from "@meetploy/db";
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

// Helper to check if domain is managed by organization domain with ployRouting
async function checkOrganizationDomain(domain: string): Promise<boolean> {
	const parts = domain.toLowerCase().split(".");

	// Try to find a matching organization domain (longest match first)
	for (let i = 0; i < parts.length - 1; i++) {
		const testApex = parts.slice(i).join(".");
		const subdomain = i === 0 ? "@" : parts.slice(0, i).join(".");

		const orgDomain = await db.query.organizationDomain.findFirst({
			where: {
				domain: { eq: testApex },
				dnsManagementMode: { eq: DnsManagementMode.PLOY_MANAGED },
				nsVerified: true,
			},
		});

		if (!orgDomain) {
			continue;
		}

		// Found an org domain, check for ployRouting DNS record
		const dnsRecord = await db.query.dnsRecord.findFirst({
			where: {
				organizationDomainId: { eq: orgDomain.id },
				name: { eq: subdomain },
				ployRouting: true,
			},
		});

		if (dnsRecord) {
			return true;
		}
	}

	return false;
}

caddyRoutes.openapi(caddyVerifyRoute, async (c) => {
	const { domain } = c.req.valid("query");

	logger.info("Caddy domain verification request", { domain });

	// Check custom domains first
	const customDomain = await db.query.customDomain.findFirst({
		where: { domain: { eq: domain.toLowerCase() } },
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

	// Check organization domains with ployRouting
	const isOrgDomain = await checkOrganizationDomain(domain);
	if (isOrgDomain) {
		logger.info("Domain verified - organization domain with ployRouting", {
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

	logger.warn("Domain verification failed - domain not found", {
		domain,
	});

	return c.json(
		{
			allowed: false,
			domain,
			message: "Domain not found in custom domains or organization domains",
		},
		403,
	);
});

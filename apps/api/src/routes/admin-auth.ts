import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { adminMiddleware } from "@/middleware/admin.js";

import {
	getAuthBlockedEmailDomains,
	updateAuthBlockedEmailDomains,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";
import {
	AUTH_BLOCKED_EMAIL_DOMAIN_LIMITS,
	normalizeBlockedEmailDomain,
} from "@meetploy/shared";

import type { ServerTypes } from "@/vars.js";

/**
 * Platform-wide blocked registration domains for Ploy Auth. Projects that
 * block disposable emails refuse sign-ups on these domains and subdomains.
 */
export const adminAuth = new OpenAPIHono<ServerTypes>();

adminAuth.use("/*", adminMiddleware);

const domainsResponseSchema = z.object({
	domains: z.array(z.string()).describe("Blocked domains, sorted."),
});

const errorSchema = z.object({ message: z.string() });

const domainsResponse = {
	200: {
		content: { "application/json": { schema: domainsResponseSchema } },
		description: "The blocked registration domains.",
	},
};

/** Normalized domain or a 400 naming the invalid input. */
function requireDomain(input: string): string {
	const result = normalizeBlockedEmailDomain(input);
	if (!result.ok) {
		throw new HTTPException(400, { message: result.error });
	}
	return result.domain;
}

const listRoute = createRoute({
	method: "get",
	path: "/auth/blocked-email-domains",
	responses: domainsResponse,
});

adminAuth.openapi(listRoute, async (c) => {
	return c.json({ domains: await getAuthBlockedEmailDomains() }, 200);
});

const addRoute = createRoute({
	method: "post",
	path: "/auth/blocked-email-domains",
	request: {
		body: {
			content: {
				"application/json": {
					schema: z.object({
						domains: z
							.array(
								z.string().max(AUTH_BLOCKED_EMAIL_DOMAIN_LIMITS.length + 2),
							)
							.min(1)
							.max(1000)
							.describe(
								"Domains to block; normalized to lowercase, already blocked ones are skipped.",
							),
					}),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: domainsResponseSchema.extend({
						added: z.array(z.string()),
					}),
				},
			},
			description: "The blocked domains after adding.",
		},
		400: {
			content: { "application/json": { schema: errorSchema } },
			description: "A domain is invalid or the list is full.",
		},
	},
});

adminAuth.openapi(addRoute, async (c) => {
	const requested = [
		...new Set(c.req.valid("json").domains.map(requireDomain)),
	];
	let added: string[] = [];
	const domains = await updateAuthBlockedEmailDomains((current) => {
		const existing = new Set(current);
		added = requested.filter((domain) => !existing.has(domain));
		const next = [...current, ...added];
		if (next.length > AUTH_BLOCKED_EMAIL_DOMAIN_LIMITS.count) {
			throw new HTTPException(400, {
				message: `At most ${AUTH_BLOCKED_EMAIL_DOMAIN_LIMITS.count} domains can be blocked`,
			});
		}
		return next;
	});
	logger.info("Added blocked registration domains", {
		added,
		adminId: c.get("user")?.id,
	});
	return c.json({ domains, added }, 200);
});

const domainParams = z.object({ domain: z.string() });

const renameRoute = createRoute({
	method: "patch",
	path: "/auth/blocked-email-domains/{domain}",
	request: {
		params: domainParams,
		body: {
			content: {
				"application/json": {
					schema: z.object({
						domain: z
							.string()
							.max(AUTH_BLOCKED_EMAIL_DOMAIN_LIMITS.length + 2)
							.describe("The corrected domain."),
					}),
				},
			},
		},
	},
	responses: {
		...domainsResponse,
		400: {
			content: { "application/json": { schema: errorSchema } },
			description: "The new domain is invalid.",
		},
		404: {
			content: { "application/json": { schema: errorSchema } },
			description: "The domain is not blocked.",
		},
		409: {
			content: { "application/json": { schema: errorSchema } },
			description: "The new domain is already blocked.",
		},
	},
});

adminAuth.openapi(renameRoute, async (c) => {
	const from = requireDomain(c.req.valid("param").domain);
	const to = requireDomain(c.req.valid("json").domain);
	const domains = await updateAuthBlockedEmailDomains((current) => {
		if (!current.includes(from)) {
			throw new HTTPException(404, { message: `${from} is not blocked` });
		}
		if (from !== to && current.includes(to)) {
			throw new HTTPException(409, { message: `${to} is already blocked` });
		}
		return current.map((domain) => (domain === from ? to : domain));
	});
	logger.info("Changed blocked registration domain", {
		from,
		to,
		adminId: c.get("user")?.id,
	});
	return c.json({ domains }, 200);
});

const removeRoute = createRoute({
	method: "delete",
	path: "/auth/blocked-email-domains/{domain}",
	request: { params: domainParams },
	responses: {
		...domainsResponse,
		404: {
			content: { "application/json": { schema: errorSchema } },
			description: "The domain is not blocked.",
		},
	},
});

adminAuth.openapi(removeRoute, async (c) => {
	const domain = requireDomain(c.req.valid("param").domain);
	const domains = await updateAuthBlockedEmailDomains((current) => {
		if (!current.includes(domain)) {
			throw new HTTPException(404, { message: `${domain} is not blocked` });
		}
		return current.filter((entry) => entry !== domain);
	});
	logger.info("Removed blocked registration domain", {
		domain,
		adminId: c.get("user")?.id,
	});
	return c.json({ domains }, 200);
});

export default adminAuth;

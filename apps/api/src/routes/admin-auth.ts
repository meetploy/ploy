import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { adminMiddleware } from "@/middleware/admin.js";

import {
	db,
	getAuthBlockedEmailDomains,
	updateAuthBlockedEmailDomains,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";
import {
	AUTH_BLOCKED_EMAIL_DOMAIN_LIMITS,
	normalizeBlockedEmailDomain,
} from "@meetploy/shared";
import { readSignInCounts } from "@meetploy/tools";

import type { ServerTypes } from "@/vars.js";

/**
 * Ploy Auth for platform staff: the platform-wide blocked registration
 * domains, which projects that block disposable emails refuse for sign-ups
 * together with their subdomains, and the sign-in counts of all projects.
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

const signInCountsResponseSchema = z.object({
	projects: z
		.array(
			z.object({
				projectId: z.string(),
				projectName: z.string().nullable(),
				organizationName: z.string().nullable(),
				success: z.number(),
				wrongPassword: z.number(),
				unknownEmail: z.number(),
				refused: z
					.number()
					.describe("Rate limited, email not verified, or refused by a hook."),
				failedAddresses: z
					.number()
					.describe("Distinct addresses with a failed sign-in, approximate."),
				failedEmails: z
					.number()
					.describe("Distinct emails with a failed sign-in, approximate."),
			}),
		)
		.describe("Projects with password sign-ins, most failures first."),
	addresses: z
		.array(
			z.object({
				address: z.string().describe("Keyed hash of the address."),
				failures: z.number(),
				projects: z.number(),
			}),
		)
		.describe(
			"Addresses with the most failed sign-ins over all projects, as seen by Ploy's edge. IPv6 counts per /64.",
		),
});

const signInCountsRoute = createRoute({
	method: "get",
	path: "/auth/sign-in-counts",
	responses: {
		200: {
			content: { "application/json": { schema: signInCountsResponseSchema } },
			description: "Password sign-ins on Ploy Auth in the last 24 hours.",
		},
		503: {
			content: { "application/json": { schema: errorSchema } },
			description: "The counts are unavailable.",
		},
	},
});

adminAuth.openapi(signInCountsRoute, async (c) => {
	const counts = await readSignInCounts();
	if (!counts) {
		throw new HTTPException(503, { message: "The counts are unavailable" });
	}
	const projects = await db.query.project.findMany({
		where: { id: { in: counts.projects.map(({ projectId }) => projectId) } },
		columns: { id: true, name: true },
		with: { organization: { columns: { name: true } } },
	});
	const byId = new Map(projects.map((project) => [project.id, project]));
	return c.json(
		{
			projects: counts.projects.map((project) => ({
				...project,
				projectName: byId.get(project.projectId)?.name ?? null,
				organizationName:
					byId.get(project.projectId)?.organization?.name ?? null,
			})),
			addresses: counts.addresses,
		},
		200,
	);
});

export default adminAuth;

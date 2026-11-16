import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { requireProjectOrgRoleForMutations } from "@/middleware/organization-role.js";

import { invalidateSWRCache } from "@meetploy/cache";
import {
	db,
	EdgeCertificateState,
	eq,
	findForeignOrganizationDomainForHostname,
	OrganizationPlan,
	ProjectStatus,
	tables,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";
import {
	getEdgeCnameTarget,
	getRedirectTargetHost,
	isPaidPlan,
	isPlatformHostname,
	normalizeRedirectTarget,
} from "@meetploy/shared";
import { getPairCandidate } from "@meetploy/tools";

import type { ServerTypes } from "@/vars.js";

export const customDomains = new OpenAPIHono<ServerTypes>();
customDomains.use("/:projectId/*", requireProjectOrgRoleForMutations());

const customDomainSchema = z.object({
	id: z.string(),
	createdAt: z.date(),
	updatedAt: z.date(),
	projectId: z.string(),
	domain: z.string(),
	branch: z.string().nullable(),
	redirectTo: z.string().nullable(),
	verified: z.boolean(),
	verifiedAt: z.date().nullable(),
});

const edgeTlsSchema = z.object({
	state: z.nativeEnum(EdgeCertificateState),
	dnsPointsToEdge: z.boolean(),
	dnsCheckedAt: z.date().nullable(),
	notAfter: z.date().nullable(),
	lastError: z.string().nullable(),
});

// Null while the Gateway certificate sync has not seen the domain yet, and
// always on installations that only run the Caddy edge.
const customDomainWithTlsSchema = customDomainSchema.extend({
	tls: edgeTlsSchema.nullable(),
});

const dnsInstructionsSchema = z.object({
	type: z.string(),
	name: z.string(),
	value: z.string(),
	ttl: z.string(),
});

const domainField = z
	.string()
	.min(1)
	.refine((val) => !val.startsWith("http://") && !val.startsWith("https://"), {
		message: "Domain must not include http:// or https:// protocol",
	})
	.refine((val) => /^[a-zA-Z0-9][a-zA-Z0-9.-]*\.[a-zA-Z]{2,}$/.test(val), {
		message:
			"Invalid domain format. Domain must contain only letters, numbers, dots, and hyphens",
	})
	.refine((val) => !val.includes(".."), {
		message: "Domain cannot contain consecutive dots",
	});

const createCustomDomainSchema = z.object({
	domain: domainField,
	branch: z.string().optional(),
	// When set, the domain redirects instead of serving a branch.
	redirectTo: z.string().min(1).optional(),
});

const updateCustomDomainSchema = z.object({
	branch: z.string().optional(),
	// Pass null to convert a redirect back into a serving domain.
	redirectTo: z.string().min(1).nullable().optional(),
});

const createDomainPairSchema = z.object({
	domain: domainField,
	// Which half of the pair serves the deployment; the other redirects to it.
	primary: z.enum(["apex", "www"]),
	branch: z.string().optional(),
});

/**
 * Drop the resolver's cached target for a hostname so a domain change takes
 * effect without waiting out the SWR window.
 */
async function invalidateDomainCache(domain: string): Promise<void> {
	await invalidateSWRCache(
		`deployment-resolver-target:${domain.toLowerCase()}`,
	);
}

function getDnsInstructions(domain: string) {
	return {
		type: "CNAME",
		name: domain.toLowerCase(),
		value: getEdgeCnameTarget(process.env),
		ttl: "3600",
	};
}

const edgeTlsColumns = {
	hostname: true,
	state: true,
	dnsPointsToEdge: true,
	dnsCheckedAt: true,
	notAfter: true,
	lastError: true,
} as const;

/**
 * Resolve the project the caller is allowed to manage, or throw 404. Shared by
 * every route in this file so the membership check cannot drift between them.
 */
/**
 * Platform hostnames belong to Ploy deployments, and a name inside another
 * organization's domain belongs to that organization, so neither may be
 * claimed as a custom domain.
 */
async function assertClaimableDomains(
	domains: string[],
	organizationId: string,
): Promise<void> {
	for (const domain of domains) {
		if (isPlatformHostname(domain, process.env)) {
			throw new HTTPException(400, {
				message: `${domain} is reserved by the platform`,
			});
		}

		if (
			await findForeignOrganizationDomainForHostname(domain, organizationId)
		) {
			throw new HTTPException(409, {
				message: `${domain} belongs to a domain registered by another organization`,
			});
		}
	}
}

async function getAuthorizedProject(userId: string, projectId: string) {
	const userOrgs = await db.query.userOrganization.findMany({
		where: {
			userId: {
				eq: userId,
			},
		},
		with: {
			organization: true,
		},
	});

	const orgIds = userOrgs
		.filter(
			(
				uo,
			): uo is typeof uo & {
				organization: NonNullable<typeof uo.organization>;
			} => uo.organization !== null,
		)
		.map((uo) => uo.organization.id);

	const project = await db.query.project.findFirst({
		where: {
			id: {
				eq: projectId,
			},
			organizationId: {
				in: orgIds,
			},
		},
		with: {
			repository: true,
		},
	});

	if (!project || project.status === ProjectStatus.DELETED) {
		throw new HTTPException(404, {
			message: "Project not found",
		});
	}

	const userOrganization = userOrgs.find(
		(uo) => uo.organization?.id === project.organizationId,
	);

	return {
		project,
		plan: userOrganization?.organization?.plan ?? OrganizationPlan.FREE,
	};
}

function requirePaidPlan(plan: OrganizationPlan) {
	if (!isPaidPlan(plan)) {
		throw new HTTPException(403, {
			message: "Custom domains require a Pro plan",
		});
	}
}

/**
 * Validate a redirect target and reject self-redirects and redirect loops.
 *
 * A loop is possible because the target may itself be a Ploy custom domain that
 * redirects onwards; the chain is walked with a small bound so a cycle is
 * caught at write time rather than becoming a browser redirect loop.
 */
async function validateRedirectTarget(
	rawTarget: string,
	domain: string,
	/** Id of the row being updated, so it is ignored while walking the chain. */
	ignoreDomainId?: string,
): Promise<string> {
	let normalized: string;
	try {
		normalized = normalizeRedirectTarget(rawTarget);
	} catch (error) {
		throw new HTTPException(400, {
			message:
				error instanceof Error ? error.message : "Invalid redirect target",
		});
	}

	const targetHost = getRedirectTargetHost(normalized);
	if (!targetHost) {
		throw new HTTPException(400, {
			message: "Invalid redirect target",
		});
	}

	if (targetHost === domain.toLowerCase()) {
		throw new HTTPException(400, {
			message: "A domain cannot redirect to itself",
		});
	}

	const seen = new Set<string>([domain.toLowerCase()]);
	let currentHost: string | null = targetHost;

	for (let hop = 0; hop < 5 && currentHost; hop++) {
		if (seen.has(currentHost)) {
			throw new HTTPException(400, {
				message: "This redirect would create a loop",
			});
		}
		seen.add(currentHost);

		const next: { id: string; redirectTo: string | null } | undefined =
			await db.query.customDomain.findFirst({
				where: {
					domain: { eq: currentHost },
				},
				columns: { id: true, redirectTo: true },
			});

		if (!next || next.id === ignoreDomainId || !next.redirectTo) {
			return normalized;
		}

		currentHost = getRedirectTargetHost(next.redirectTo);
	}

	return normalized;
}

const listCustomDomainsRoute = createRoute({
	method: "get",
	path: "/{projectId}",
	request: {
		params: z.object({
			projectId: z.string(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						domains: z.array(customDomainWithTlsSchema.openapi({})),
						cnameTarget: z.string(),
					}),
				},
			},
			description: "Custom domains retrieved successfully.",
		},
	},
});

const createCustomDomainRoute = createRoute({
	method: "post",
	path: "/{projectId}",
	request: {
		params: z.object({
			projectId: z.string(),
		}),
		body: {
			content: {
				"application/json": {
					schema: createCustomDomainSchema,
				},
			},
		},
	},
	responses: {
		201: {
			content: {
				"application/json": {
					schema: z.object({
						domain: customDomainSchema.openapi({}),
						dnsInstructions: dnsInstructionsSchema,
					}),
				},
			},
			description: "Custom domain created successfully.",
		},
		401: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Unauthorized.",
		},
		403: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Pro plan required for custom domains.",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Project not found.",
		},
		409: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Domain already exists.",
		},
	},
});

const pairSuggestionRoute = createRoute({
	method: "get",
	path: "/{projectId}/pair-suggestion",
	request: {
		params: z.object({
			projectId: z.string(),
		}),
		query: z.object({
			domain: z.string(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						// False when the domain is not an apex or the www of one, so
						// there is no counterpart worth offering.
						pairable: z.boolean(),
						apex: z.string().nullable(),
						www: z.string().nullable(),
						given: z.enum(["apex", "www"]).nullable(),
						apexTaken: z.boolean(),
						wwwTaken: z.boolean(),
					}),
				},
			},
			description: "Pair suggestion for the given domain.",
		},
		401: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Unauthorized.",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Project not found.",
		},
	},
});

const createDomainPairRoute = createRoute({
	method: "post",
	path: "/{projectId}/pair",
	request: {
		params: z.object({
			projectId: z.string(),
		}),
		body: {
			content: {
				"application/json": {
					schema: createDomainPairSchema,
				},
			},
		},
	},
	responses: {
		201: {
			content: {
				"application/json": {
					schema: z.object({
						serving: customDomainSchema.openapi({}),
						redirecting: customDomainSchema.openapi({}),
						dnsInstructions: z.array(dnsInstructionsSchema),
					}),
				},
			},
			description: "Domain pair created successfully.",
		},
		400: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Domain is not an apex or www domain.",
		},
		401: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Unauthorized.",
		},
		403: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Pro plan required for custom domains.",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Project not found.",
		},
		409: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "One of the domains is already in use.",
		},
	},
});

const deleteCustomDomainRoute = createRoute({
	method: "delete",
	path: "/{projectId}/{domainId}",
	request: {
		params: z.object({
			projectId: z.string(),
			domainId: z.string(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Custom domain deleted successfully.",
		},
		401: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Unauthorized.",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Custom domain not found.",
		},
	},
});

const checkCustomDomainRoute = createRoute({
	method: "post",
	path: "/{projectId}/{domainId}/check",
	request: {
		params: z.object({
			projectId: z.string(),
			domainId: z.string(),
		}),
	},
	responses: {
		202: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "DNS and certificate check scheduled.",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Custom domain not found.",
		},
	},
});

const updateCustomDomainRoute = createRoute({
	method: "patch",
	path: "/{projectId}/{domainId}",
	request: {
		params: z.object({
			projectId: z.string(),
			domainId: z.string(),
		}),
		body: {
			content: {
				"application/json": {
					schema: updateCustomDomainSchema,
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
						domain: customDomainSchema.openapi({}),
					}),
				},
			},
			description: "Custom domain updated successfully.",
		},
		401: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Unauthorized.",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Custom domain not found.",
		},
	},
});

customDomains.openapi(listCustomDomainsRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const { projectId } = c.req.param();

	await getAuthorizedProject(user.id, projectId);

	const domains = await db.query.customDomain.findMany({
		where: {
			projectId: {
				eq: projectId,
			},
		},
		orderBy: { createdAt: "asc" },
	});

	const certificates =
		domains.length > 0
			? await db.query.edgeCertificate.findMany({
					where: {
						hostname: { in: domains.map((domain) => domain.domain) },
					},
					columns: edgeTlsColumns,
				})
			: [];
	const tlsByHostname = new Map(
		certificates.map(({ hostname, ...tls }) => [hostname, tls]),
	);

	return c.json({
		domains: domains.map((domain) => ({
			...domain,
			tls: tlsByHostname.get(domain.domain) ?? null,
		})),
		cnameTarget: getEdgeCnameTarget(process.env),
	});
});

customDomains.openapi(checkCustomDomainRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const { projectId, domainId } = c.req.param();

	await getAuthorizedProject(user.id, projectId);

	const domain = await db.query.customDomain.findFirst({
		where: {
			id: { eq: domainId },
			projectId: { eq: projectId },
		},
		columns: { domain: true },
	});

	if (!domain) {
		throw new HTTPException(404, {
			message: "Custom domain not found",
		});
	}

	// The edge TLS worker picks due rows up within a minute; resetting the
	// backoff makes a domain whose DNS was just fixed get checked right away.
	const now = new Date();
	await db
		.insert(tables.edgeCertificate)
		.values({ hostname: domain.domain, nextDnsCheckAt: now })
		.onConflictDoUpdate({
			target: tables.edgeCertificate.hostname,
			set: { nextDnsCheckAt: now, dnsFailures: 0 },
		});

	return c.json({ message: "Check scheduled" }, 202);
});

customDomains.openapi(createCustomDomainRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const { projectId } = c.req.param();
	const { domain, branch, redirectTo } = c.req.valid("json");
	const normalizedDomain = domain.toLowerCase();

	const { project, plan } = await getAuthorizedProject(user.id, projectId);

	requirePaidPlan(plan);

	await assertClaimableDomains([normalizedDomain], project.organizationId);

	const existingDomain = await db.query.customDomain.findFirst({
		where: {
			domain: {
				eq: normalizedDomain,
			},
		},
	});

	if (existingDomain) {
		throw new HTTPException(409, {
			message:
				existingDomain.projectId === projectId
					? "This domain is already configured for this project"
					: "This domain is already in use",
		});
	}

	// A redirecting domain never serves a deployment, so it carries no branch.
	// Several domains may serve the same branch; the UI warns about the
	// duplicate up front and the user decides whether to keep it.
	const normalizedRedirectTo = redirectTo
		? await validateRedirectTarget(redirectTo, normalizedDomain)
		: null;

	const targetBranch = normalizedRedirectTo
		? null
		: (branch ?? project.repository?.defaultBranch ?? "main");

	const [newDomain] = await db
		.insert(tables.customDomain)
		.values({
			projectId,
			domain: normalizedDomain,
			branch: targetBranch,
			redirectTo: normalizedRedirectTo,
			verified: false,
		})
		.returning();

	await invalidateDomainCache(normalizedDomain);

	logger.info("Custom domain created", {
		projectId,
		domain: normalizedDomain,
		branch: targetBranch,
		redirectTo: normalizedRedirectTo,
	});

	return c.json(
		{
			domain: newDomain,
			dnsInstructions: getDnsInstructions(normalizedDomain),
		},
		201,
	);
});

customDomains.openapi(pairSuggestionRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const { projectId } = c.req.param();
	const { domain } = c.req.valid("query");

	await getAuthorizedProject(user.id, projectId);

	const pair = getPairCandidate(domain);

	const existing = pair
		? await db.query.customDomain.findMany({
				where: {
					domain: {
						in: [pair.apex, pair.www],
					},
				},
				columns: { domain: true },
			})
		: [];

	const takenDomains = new Set(existing.map((row) => row.domain));

	return c.json(
		{
			pairable: pair !== null,
			apex: pair?.apex ?? null,
			www: pair?.www ?? null,
			given: pair?.given ?? null,
			apexTaken: pair ? takenDomains.has(pair.apex) : false,
			wwwTaken: pair ? takenDomains.has(pair.www) : false,
		},
		200,
	);
});

customDomains.openapi(createDomainPairRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const { projectId } = c.req.param();
	const { domain, primary, branch } = c.req.valid("json");

	const { project, plan } = await getAuthorizedProject(user.id, projectId);

	requirePaidPlan(plan);

	const pair = getPairCandidate(domain);

	if (!pair) {
		throw new HTTPException(400, {
			message:
				"Only a root domain or its www subdomain can be set up as a pair",
		});
	}

	await assertClaimableDomains([pair.apex, pair.www], project.organizationId);

	const servingDomain = primary === "apex" ? pair.apex : pair.www;
	const redirectingDomain = primary === "apex" ? pair.www : pair.apex;

	// Check both hostnames up front so a collision never leaves half a pair.
	const existing = await db.query.customDomain.findMany({
		where: {
			domain: {
				in: [pair.apex, pair.www],
			},
		},
		columns: { domain: true },
	});

	if (existing.length > 0) {
		throw new HTTPException(409, {
			message: `${existing.map((row) => row.domain).join(" and ")} ${
				existing.length === 1 ? "is" : "are"
			} already in use`,
		});
	}

	const defaultBranch = project.repository?.defaultBranch ?? "main";
	const targetBranch = branch ?? defaultBranch;

	const { serving, redirecting } = await db.transaction(async (tx) => {
		const [servingRow] = await tx
			.insert(tables.customDomain)
			.values({
				projectId,
				domain: servingDomain,
				branch: targetBranch,
				redirectTo: null,
				verified: false,
			})
			.returning();

		const [redirectingRow] = await tx
			.insert(tables.customDomain)
			.values({
				projectId,
				domain: redirectingDomain,
				branch: null,
				redirectTo: `https://${servingDomain}`,
				verified: false,
			})
			.returning();

		return { serving: servingRow, redirecting: redirectingRow };
	});

	await Promise.all([
		invalidateDomainCache(servingDomain),
		invalidateDomainCache(redirectingDomain),
	]);

	logger.info("Custom domain pair created", {
		projectId,
		servingDomain,
		redirectingDomain,
		branch: targetBranch,
	});

	return c.json(
		{
			serving,
			redirecting,
			dnsInstructions: [
				getDnsInstructions(servingDomain),
				getDnsInstructions(redirectingDomain),
			],
		},
		201,
	);
});

customDomains.openapi(updateCustomDomainRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const { projectId, domainId } = c.req.param();
	const { branch, redirectTo } = c.req.valid("json");

	const { project } = await getAuthorizedProject(user.id, projectId);

	const domain = await db.query.customDomain.findFirst({
		where: {
			id: {
				eq: domainId,
			},
			projectId: {
				eq: projectId,
			},
		},
	});

	if (!domain) {
		throw new HTTPException(404, {
			message: "Custom domain not found",
		});
	}

	const updateData: {
		branch?: string | null;
		redirectTo?: string | null;
	} = {};

	if (redirectTo !== undefined) {
		if (redirectTo === null) {
			// Converting back to a serving domain: it must pick up a branch.
			updateData.redirectTo = null;
			updateData.branch = branch ?? project.repository?.defaultBranch ?? "main";
		} else {
			updateData.redirectTo = await validateRedirectTarget(
				redirectTo,
				domain.domain,
				domainId,
			);
			// A redirecting domain serves no branch.
			updateData.branch = null;
		}
	} else if (branch !== undefined) {
		if (domain.redirectTo) {
			throw new HTTPException(400, {
				message:
					"A redirecting domain has no branch. Remove the redirect first.",
			});
		}

		updateData.branch = branch;
	}

	// Drizzle rejects an empty `set`, so a no-op body returns the row unchanged.
	if (Object.keys(updateData).length === 0) {
		return c.json({
			message: "Custom domain updated successfully",
			domain,
		});
	}

	const [updatedDomain] = await db
		.update(tables.customDomain)
		.set(updateData)
		.where(eq(tables.customDomain.id, domainId))
		.returning();

	await invalidateDomainCache(domain.domain);

	logger.info("Custom domain updated", {
		projectId,
		domainId,
		updates: updateData,
	});

	return c.json({
		message: "Custom domain updated successfully",
		domain: updatedDomain,
	});
});

customDomains.openapi(deleteCustomDomainRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const { projectId, domainId } = c.req.param();

	await getAuthorizedProject(user.id, projectId);

	const domain = await db.query.customDomain.findFirst({
		where: {
			id: {
				eq: domainId,
			},
			projectId: {
				eq: projectId,
			},
		},
	});

	if (!domain) {
		throw new HTTPException(404, {
			message: "Custom domain not found",
		});
	}

	await db
		.delete(tables.customDomain)
		.where(eq(tables.customDomain.id, domainId));

	await invalidateDomainCache(domain.domain);

	logger.info("Custom domain deleted", {
		projectId,
		domainId,
		domain: domain.domain,
	});

	return c.json({
		message: "Custom domain deleted successfully",
	});
});

export default customDomains;

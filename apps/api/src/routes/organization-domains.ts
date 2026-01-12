import { randomBytes } from "crypto";

import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import {
	db,
	DnsManagementMode,
	DomainVerificationStatus,
	eq,
	OrganizationPlan,
	tables,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";

import type { ServerTypes } from "@/vars.js";

export const organizationDomains = new OpenAPIHono<ServerTypes>();

// Nameserver pool configuration (Cloudflare-style per-org NS)
// These nameservers all resolve to the same DNS service but prevent domain hijacking
const NS_POOL = [
	{ ns1: "ada.ns.ploy.io", ns2: "bob.ns.ploy.io" },
	{ ns1: "carl.ns.ploy.io", ns2: "dana.ns.ploy.io" },
	{ ns1: "eve.ns.ploy.io", ns2: "finn.ns.ploy.io" },
	{ ns1: "gina.ns.ploy.io", ns2: "hank.ns.ploy.io" },
	{ ns1: "iris.ns.ploy.io", ns2: "jake.ns.ploy.io" },
	{ ns1: "kate.ns.ploy.io", ns2: "luke.ns.ploy.io" },
	{ ns1: "mary.ns.ploy.io", ns2: "nick.ns.ploy.io" },
	{ ns1: "olga.ns.ploy.io", ns2: "paul.ns.ploy.io" },
];

// Get assigned NS for an org, or assign new ones if not yet assigned
async function getOrAssignNameservers(
	orgId: string,
): Promise<{ ns1: string; ns2: string }> {
	const org = await db.query.organization.findFirst({
		where: { id: { eq: orgId } },
	});

	if (!org) {
		throw new HTTPException(404, { message: "Organization not found" });
	}

	// If already assigned, return existing
	if (org.assignedNs1 && org.assignedNs2) {
		return { ns1: org.assignedNs1, ns2: org.assignedNs2 };
	}

	// Assign new NS pair based on org ID hash for consistent assignment
	const hashCode = orgId.split("").reduce((acc, char) => {
		const hash = (acc << 5) - acc + char.charCodeAt(0);
		return hash & hash;
	}, 0);
	const nsIndex = Math.abs(hashCode) % NS_POOL.length;
	const assigned = NS_POOL[nsIndex];

	// Update org with assigned NS
	await db
		.update(tables.organization)
		.set({
			assignedNs1: assigned.ns1,
			assignedNs2: assigned.ns2,
		})
		.where(eq(tables.organization.id, orgId));

	logger.info("Assigned nameservers to organization", {
		orgId,
		ns1: assigned.ns1,
		ns2: assigned.ns2,
	});

	return assigned;
}

const organizationDomainSchema = z.object({
	id: z.string(),
	createdAt: z.date(),
	updatedAt: z.date(),
	organizationId: z.string(),
	domain: z.string(),
	verificationStatus: z.enum(["pending", "verified", "failed"]),
	verificationToken: z.string(),
	verifiedAt: z.date().nullable(),
	dnsManagementMode: z.enum(["ploy_managed", "third_party"]),
	nsVerified: z.boolean(),
	nsVerifiedAt: z.date().nullable(),
	assignedNs1: z.string().nullable(),
	assignedNs2: z.string().nullable(),
});

const createOrganizationDomainSchema = z.object({
	domain: z
		.string()
		.min(1)
		.refine(
			(val) => !val.startsWith("http://") && !val.startsWith("https://"),
			{
				message: "Domain must not include http:// or https:// protocol",
			},
		)
		.refine((val) => /^[a-zA-Z0-9][a-zA-Z0-9.-]*\.[a-zA-Z]{2,}$/.test(val), {
			message:
				"Invalid domain format. Domain must contain only letters, numbers, dots, and hyphens",
		})
		.refine((val) => !val.includes(".."), {
			message: "Domain cannot contain consecutive dots",
		}),
	dnsManagementMode: z
		.enum(["ploy_managed", "third_party"])
		.default("third_party"),
});

const updateOrganizationDomainSchema = z.object({
	dnsManagementMode: z.enum(["ploy_managed", "third_party"]).optional(),
});

// Helper to get user's organizations
async function getUserOrganizations(userId: string) {
	return await db.query.userOrganization.findMany({
		where: { userId: { eq: userId } },
		with: { organization: true },
	});
}

// Helper to verify user has access to organization
async function verifyOrgAccess(userId: string, orgId: string) {
	const userOrgs = await getUserOrganizations(userId);
	const userOrg = userOrgs.find((uo) => uo.organization?.id === orgId);

	if (!userOrg || !userOrg.organization) {
		throw new HTTPException(404, { message: "Organization not found" });
	}

	return userOrg;
}

// List organization domains
const listOrganizationDomainsRoute = createRoute({
	method: "get",
	path: "/{orgId}/domains",
	request: {
		params: z.object({ orgId: z.string() }),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						domains: z.array(organizationDomainSchema.openapi({})),
					}),
				},
			},
			description: "Organization domains retrieved successfully.",
		},
	},
});

organizationDomains.openapi(listOrganizationDomainsRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { orgId } = c.req.param();
	await verifyOrgAccess(user.id, orgId);

	const domains = await db.query.organizationDomain.findMany({
		where: { organizationId: { eq: orgId } },
	});

	return c.json({ domains });
});

// Create organization domain
const createOrganizationDomainRoute = createRoute({
	method: "post",
	path: "/{orgId}/domains",
	request: {
		params: z.object({ orgId: z.string() }),
		body: {
			content: {
				"application/json": { schema: createOrganizationDomainSchema },
			},
		},
	},
	responses: {
		201: {
			content: {
				"application/json": {
					schema: z.object({
						domain: organizationDomainSchema.openapi({}),
						verificationInstructions: z.object({
							type: z.string(),
							name: z.string(),
							value: z.string(),
							ttl: z.string(),
						}),
						nameservers: z.array(z.string()).optional(),
					}),
				},
			},
			description: "Organization domain created successfully.",
		},
	},
});

organizationDomains.openapi(createOrganizationDomainRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { orgId } = c.req.param();
	const { domain, dnsManagementMode } = c.req.valid("json");

	const userOrg = await verifyOrgAccess(user.id, orgId);

	// Check for Pro plan
	if (userOrg.organization?.plan !== OrganizationPlan.PRO) {
		throw new HTTPException(403, {
			message: "Organization domains require a Pro plan",
		});
	}

	// Check if domain already exists
	const existingDomain = await db.query.organizationDomain.findFirst({
		where: { domain: { eq: domain.toLowerCase() } },
	});

	if (existingDomain) {
		throw new HTTPException(409, {
			message: "This domain is already registered",
		});
	}

	// Generate verification token
	const verificationToken = `ploy-verify-${randomBytes(16).toString("hex")}`;

	// For Ploy-managed DNS, assign nameservers from the org's pool
	let assignedNs1: string | null = null;
	let assignedNs2: string | null = null;

	if (dnsManagementMode === "ploy_managed") {
		const ns = await getOrAssignNameservers(orgId);
		assignedNs1 = ns.ns1;
		assignedNs2 = ns.ns2;
	}

	const [newDomain] = await db
		.insert(tables.organizationDomain)
		.values({
			organizationId: orgId,
			domain: domain.toLowerCase(),
			verificationStatus: DomainVerificationStatus.PENDING,
			verificationToken,
			dnsManagementMode:
				dnsManagementMode === "ploy_managed"
					? DnsManagementMode.PLOY_MANAGED
					: DnsManagementMode.THIRD_PARTY,
			nsVerified: false,
			assignedNs1,
			assignedNs2,
		})
		.returning();

	logger.info("Organization domain created", {
		orgId,
		domain: domain.toLowerCase(),
		dnsManagementMode,
		assignedNs1,
		assignedNs2,
	});

	const nameservers =
		dnsManagementMode === "ploy_managed" && assignedNs1 && assignedNs2
			? [assignedNs1, assignedNs2]
			: undefined;

	return c.json(
		{
			domain: newDomain,
			verificationInstructions: {
				type: "TXT",
				name: `_ploy-verification.${domain.toLowerCase()}`,
				value: verificationToken,
				ttl: "3600",
			},
			nameservers,
		},
		201,
	);
});

// Get organization domain
const getOrganizationDomainRoute = createRoute({
	method: "get",
	path: "/{orgId}/domains/{domainId}",
	request: {
		params: z.object({
			orgId: z.string(),
			domainId: z.string(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						domain: organizationDomainSchema.openapi({}),
						nameservers: z.array(z.string()).optional(),
					}),
				},
			},
			description: "Organization domain retrieved successfully.",
		},
	},
});

organizationDomains.openapi(getOrganizationDomainRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { orgId, domainId } = c.req.param();
	await verifyOrgAccess(user.id, orgId);

	const domain = await db.query.organizationDomain.findFirst({
		where: {
			id: { eq: domainId },
			organizationId: { eq: orgId },
		},
	});

	if (!domain) {
		throw new HTTPException(404, { message: "Domain not found" });
	}

	// Use assigned NS from domain if available, otherwise from org
	let nameservers: string[] | undefined;
	if (domain.dnsManagementMode === DnsManagementMode.PLOY_MANAGED) {
		if (domain.assignedNs1 && domain.assignedNs2) {
			nameservers = [domain.assignedNs1, domain.assignedNs2];
		} else {
			// Fallback: get from org
			const ns = await getOrAssignNameservers(orgId);
			nameservers = [ns.ns1, ns.ns2];
		}
	}

	return c.json({ domain, nameservers });
});

// Update organization domain
const updateOrganizationDomainRoute = createRoute({
	method: "patch",
	path: "/{orgId}/domains/{domainId}",
	request: {
		params: z.object({
			orgId: z.string(),
			domainId: z.string(),
		}),
		body: {
			content: {
				"application/json": { schema: updateOrganizationDomainSchema },
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
						domain: organizationDomainSchema.openapi({}),
					}),
				},
			},
			description: "Organization domain updated successfully.",
		},
	},
});

organizationDomains.openapi(updateOrganizationDomainRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { orgId, domainId } = c.req.param();
	const { dnsManagementMode } = c.req.valid("json");

	await verifyOrgAccess(user.id, orgId);

	const existingDomain = await db.query.organizationDomain.findFirst({
		where: {
			id: { eq: domainId },
			organizationId: { eq: orgId },
		},
	});

	if (!existingDomain) {
		throw new HTTPException(404, { message: "Domain not found" });
	}

	const updateData: Partial<typeof tables.organizationDomain.$inferInsert> = {};

	if (dnsManagementMode !== undefined) {
		updateData.dnsManagementMode =
			dnsManagementMode === "ploy_managed"
				? DnsManagementMode.PLOY_MANAGED
				: DnsManagementMode.THIRD_PARTY;
		// Reset NS verification when mode changes
		updateData.nsVerified = false;
		updateData.nsVerifiedAt = null;
	}

	const [updatedDomain] = await db
		.update(tables.organizationDomain)
		.set(updateData)
		.where(eq(tables.organizationDomain.id, domainId))
		.returning();

	logger.info("Organization domain updated", { orgId, domainId, updateData });

	return c.json({
		message: "Domain updated successfully",
		domain: updatedDomain,
	});
});

// Delete organization domain
const deleteOrganizationDomainRoute = createRoute({
	method: "delete",
	path: "/{orgId}/domains/{domainId}",
	request: {
		params: z.object({
			orgId: z.string(),
			domainId: z.string(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": { schema: z.object({ message: z.string() }) },
			},
			description: "Organization domain deleted successfully.",
		},
	},
});

organizationDomains.openapi(deleteOrganizationDomainRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { orgId, domainId } = c.req.param();
	await verifyOrgAccess(user.id, orgId);

	const domain = await db.query.organizationDomain.findFirst({
		where: {
			id: { eq: domainId },
			organizationId: { eq: orgId },
		},
	});

	if (!domain) {
		throw new HTTPException(404, { message: "Domain not found" });
	}

	await db
		.delete(tables.organizationDomain)
		.where(eq(tables.organizationDomain.id, domainId));

	logger.info("Organization domain deleted", {
		orgId,
		domainId,
		domain: domain.domain,
	});

	return c.json({ message: "Domain deleted successfully" });
});

// Verify domain ownership (TXT record check)
const verifyDomainRoute = createRoute({
	method: "post",
	path: "/{orgId}/domains/{domainId}/verify",
	request: {
		params: z.object({
			orgId: z.string(),
			domainId: z.string(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						verified: z.boolean(),
						message: z.string(),
						domain: organizationDomainSchema.openapi({}).optional(),
					}),
				},
			},
			description: "Verification check completed.",
		},
	},
});

organizationDomains.openapi(verifyDomainRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { orgId, domainId } = c.req.param();
	await verifyOrgAccess(user.id, orgId);

	const domain = await db.query.organizationDomain.findFirst({
		where: {
			id: { eq: domainId },
			organizationId: { eq: orgId },
		},
	});

	if (!domain) {
		throw new HTTPException(404, { message: "Domain not found" });
	}

	// Perform DNS TXT lookup
	const dns = await import("dns/promises");
	const txtRecordName = `_ploy-verification.${domain.domain}`;

	try {
		const txtRecords = await dns.resolveTxt(txtRecordName);
		const flattenedRecords = txtRecords.flat();

		if (flattenedRecords.includes(domain.verificationToken)) {
			// Verification successful
			const [updatedDomain] = await db
				.update(tables.organizationDomain)
				.set({
					verificationStatus: DomainVerificationStatus.VERIFIED,
					verifiedAt: new Date(),
				})
				.where(eq(tables.organizationDomain.id, domainId))
				.returning();

			logger.info("Domain verification successful", {
				orgId,
				domainId,
				domain: domain.domain,
			});

			return c.json({
				verified: true,
				message: "Domain verified successfully",
				domain: updatedDomain,
			});
		}

		return c.json({
			verified: false,
			message: `TXT record found but token does not match. Expected: ${domain.verificationToken}`,
		});
	} catch (error) {
		logger.debug("DNS TXT lookup failed", {
			txtRecordName,
			error,
		});

		return c.json({
			verified: false,
			message: `Could not find TXT record at ${txtRecordName}. Please add the verification TXT record and try again.`,
		});
	}
});

// Verify NS records (for Ploy-managed DNS)
const verifyNsRoute = createRoute({
	method: "post",
	path: "/{orgId}/domains/{domainId}/verify-ns",
	request: {
		params: z.object({
			orgId: z.string(),
			domainId: z.string(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						verified: z.boolean(),
						message: z.string(),
						domain: organizationDomainSchema.openapi({}).optional(),
					}),
				},
			},
			description: "NS verification check completed.",
		},
	},
});

organizationDomains.openapi(verifyNsRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { orgId, domainId } = c.req.param();
	await verifyOrgAccess(user.id, orgId);

	const domain = await db.query.organizationDomain.findFirst({
		where: {
			id: { eq: domainId },
			organizationId: { eq: orgId },
		},
	});

	if (!domain) {
		throw new HTTPException(404, { message: "Domain not found" });
	}

	if (domain.dnsManagementMode !== DnsManagementMode.PLOY_MANAGED) {
		throw new HTTPException(400, {
			message: "NS verification is only for Ploy-managed DNS domains",
		});
	}

	// Get expected NS - use assigned NS from domain/org
	let expectedNs: string[];
	if (domain.assignedNs1 && domain.assignedNs2) {
		expectedNs = [
			domain.assignedNs1.toLowerCase(),
			domain.assignedNs2.toLowerCase(),
		];
	} else {
		const ns = await getOrAssignNameservers(orgId);
		expectedNs = [ns.ns1.toLowerCase(), ns.ns2.toLowerCase()];
	}

	// Perform DNS NS lookup
	const dns = await import("dns/promises");

	try {
		const nsRecords = await dns.resolveNs(domain.domain);
		const normalizedNsRecords = nsRecords.map((ns) => ns.toLowerCase());

		// Check if BOTH expected NS are present (stricter check for security)
		const hasAllNs = expectedNs.every((expected) =>
			normalizedNsRecords.includes(expected),
		);

		if (hasAllNs) {
			// Also update domain verification status to verified since NS is verified
			const [updatedDomain] = await db
				.update(tables.organizationDomain)
				.set({
					nsVerified: true,
					nsVerifiedAt: new Date(),
					verificationStatus: DomainVerificationStatus.VERIFIED,
					verifiedAt: new Date(),
				})
				.where(eq(tables.organizationDomain.id, domainId))
				.returning();

			logger.info("NS verification successful", {
				orgId,
				domainId,
				domain: domain.domain,
				nsRecords: normalizedNsRecords,
				expectedNs,
			});

			return c.json({
				verified: true,
				message:
					"NS records verified successfully. Ploy DNS is now active for this domain.",
				domain: updatedDomain,
			});
		}

		return c.json({
			verified: false,
			message: `NS records do not point to your assigned Ploy nameservers. Current NS: ${normalizedNsRecords.join(", ")}. Expected: ${expectedNs.join(", ")}`,
		});
	} catch (error) {
		logger.debug("DNS NS lookup failed", {
			domain: domain.domain,
			error,
		});

		return c.json({
			verified: false,
			message: `Could not resolve NS records for ${domain.domain}. Please update your domain registrar's nameservers to: ${expectedNs.join(", ")}`,
		});
	}
});

// Get nameservers info
const getNameserversRoute = createRoute({
	method: "get",
	path: "/{orgId}/domains/{domainId}/nameservers",
	request: {
		params: z.object({
			orgId: z.string(),
			domainId: z.string(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						nameservers: z.array(z.string()),
					}),
				},
			},
			description: "Nameservers retrieved successfully.",
		},
	},
});

organizationDomains.openapi(getNameserversRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { orgId, domainId } = c.req.param();
	await verifyOrgAccess(user.id, orgId);

	const domain = await db.query.organizationDomain.findFirst({
		where: {
			id: { eq: domainId },
			organizationId: { eq: orgId },
		},
	});

	if (!domain) {
		throw new HTTPException(404, { message: "Domain not found" });
	}

	// Return assigned NS from domain if available, otherwise get/assign from org
	let nameservers: string[];
	if (domain.assignedNs1 && domain.assignedNs2) {
		nameservers = [domain.assignedNs1, domain.assignedNs2];
	} else {
		const ns = await getOrAssignNameservers(orgId);
		nameservers = [ns.ns1, ns.ns2];
	}

	return c.json({ nameservers });
});

export default organizationDomains;

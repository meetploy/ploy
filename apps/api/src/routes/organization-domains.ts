import { randomBytes } from "crypto";

import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { lookupExternalNameservers } from "@/lib/dns-records.js";
import { requireOrgRoleForMutations } from "@/middleware/organization-role.js";

import {
	db,
	DnsManagementMode,
	DomainVerificationStatus,
	eq,
	inArray,
	OrganizationStatus,
	tables,
	DnsSyncStatus,
} from "@meetploy/db";
import {
	getDnsProvider,
	queueDomainSync,
	syncDomainToProvider,
} from "@meetploy/dns";
import { logger } from "@meetploy/logger";
import { canManageOrganization, isPaidPlan } from "@meetploy/shared";

import type { ServerTypes } from "@/vars.js";

export const organizationDomains = new OpenAPIHono<ServerTypes>();
organizationDomains.use("/:orgId/*", requireOrgRoleForMutations());

// Provision the authoritative zone for a Ploy-managed domain and store the
// provider handle plus the nameservers the registrar must delegate to.
async function provisionDnsZone(
	orgId: string,
	domainId: string,
	domain: string,
): Promise<string[]> {
	const provider = getDnsProvider();
	const zone = await provider.provisionZone({
		domain,
		organizationId: orgId,
		domainId,
	});

	await db
		.update(tables.organizationDomain)
		.set({
			dnsProvider: provider.id,
			dnsZoneRef: zone.zoneRef,
			assignedNameservers: zone.nameservers,
			dnsSyncStatus: DnsSyncStatus.PENDING,
			dnsSyncError: null,
		})
		.where(eq(tables.organizationDomain.id, domainId));

	return zone.nameservers;
}

type OrganizationDomainRow = typeof tables.organizationDomain.$inferSelect;

// Nameservers a Ploy-managed domain is delegated to. A domain that predates
// its provider zone gets one provisioned on first use.
async function domainNameservers(
	domain: OrganizationDomainRow,
): Promise<string[]> {
	if (domain.assignedNameservers && domain.assignedNameservers.length > 0) {
		return domain.assignedNameservers;
	}

	if (domain.dnsZoneRef) {
		return await getDnsProvider(domain.dnsProvider).nameservers(
			domain.dnsZoneRef,
		);
	}

	return await provisionDnsZone(
		domain.organizationId,
		domain.id,
		domain.domain,
	);
}

// Tear down the authoritative zone. A provider failure must not block the
// domain change that triggered it, so it is logged and swallowed.
async function deleteDnsZone(domain: OrganizationDomainRow): Promise<void> {
	if (!domain.dnsZoneRef) {
		return;
	}

	try {
		await getDnsProvider(domain.dnsProvider).deleteZone(domain.dnsZoneRef);
	} catch (error) {
		logger.error("Could not delete the DNS zone", {
			domainId: domain.id,
			domain: domain.domain,
			error: String(error),
		});
	}
}

// Remember who served the domain before Ploy, so records left behind there can
// be detected after the nameserver switch.
async function lookupPreviousNameservers(
	domain: string,
	assignedNameservers: string[] | null,
): Promise<string[] | null> {
	const nameservers = await lookupExternalNameservers(
		domain,
		assignedNameservers,
	);
	return nameservers.length > 0 ? nameservers : null;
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
	assignedNameservers: z.array(z.string()).nullable(),
	dnsProvider: z.enum(["self_hosted", "google_cloud_dns"]),
	dnsSyncStatus: z.enum(["pending", "synced", "failed"]),
	dnsSyncedAt: z.date().nullable(),
	dnsSyncError: z.string().nullable(),
	previousNameservers: z.array(z.string()).nullable(),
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
		query: z.object({ search: z.string().optional() }),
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
	const { search } = c.req.valid("query");
	await verifyOrgAccess(user.id, orgId);

	const trimmedSearch = search?.trim();

	const domains = await db.query.organizationDomain.findMany({
		where: {
			organizationId: { eq: orgId },
			...(trimmedSearch ? { domain: { ilike: `%${trimmedSearch}%` } } : {}),
		},
		orderBy: { domain: "asc" },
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
	if (!isPaidPlan(userOrg.organization?.plan)) {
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

	const previousNameservers =
		dnsManagementMode === "ploy_managed"
			? await lookupPreviousNameservers(domain.toLowerCase(), null)
			: null;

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
			previousNameservers,
		})
		.returning();

	// The zone is named after the domain row, so it is provisioned once the row
	// exists. A provider failure rolls the row back rather than leaving a
	// Ploy-managed domain nobody can delegate to.
	let createdDomain = newDomain;
	let nameservers: string[] | undefined;

	if (dnsManagementMode === "ploy_managed") {
		try {
			nameservers = await provisionDnsZone(
				orgId,
				newDomain.id,
				newDomain.domain,
			);
		} catch (error) {
			await db
				.delete(tables.organizationDomain)
				.where(eq(tables.organizationDomain.id, newDomain.id));

			logger.error("Could not provision DNS for organization domain", {
				orgId,
				domain: newDomain.domain,
				error: String(error),
			});

			throw new HTTPException(502, {
				message: "Could not set up DNS for this domain. Please try again.",
			});
		}

		const provisioned = await db.query.organizationDomain.findFirst({
			where: { id: { eq: newDomain.id } },
		});

		if (provisioned) {
			createdDomain = provisioned;
		}
	}

	logger.info("Organization domain created", {
		orgId,
		domain: domain.toLowerCase(),
		dnsManagementMode,
		nameservers,
	});

	return c.json(
		{
			domain: createdDomain,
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

	// Use assigned NS from domain if available, otherwise from the provider
	let nameservers: string[] | undefined;
	if (domain.dnsManagementMode === DnsManagementMode.PLOY_MANAGED) {
		nameservers = await domainNameservers(domain);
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
	let provisionZone = false;

	if (dnsManagementMode !== undefined) {
		updateData.dnsManagementMode =
			dnsManagementMode === "ploy_managed"
				? DnsManagementMode.PLOY_MANAGED
				: DnsManagementMode.THIRD_PARTY;
		// Reset NS verification when mode changes
		updateData.nsVerified = false;
		updateData.nsVerifiedAt = null;

		const wasPloyManaged =
			existingDomain.dnsManagementMode === DnsManagementMode.PLOY_MANAGED;

		if (updateData.dnsManagementMode === DnsManagementMode.PLOY_MANAGED) {
			provisionZone = !wasPloyManaged || !existingDomain.dnsZoneRef;
		} else if (wasPloyManaged) {
			// Handing authority back to the customer's own DNS: the zone goes away.
			await deleteDnsZone(existingDomain);
			updateData.dnsZoneRef = null;
			updateData.assignedNameservers = null;
			updateData.dnsSyncStatus = DnsSyncStatus.PENDING;
			updateData.dnsSyncedRevision = 0;
			updateData.dnsSyncError = null;
		}

		if (
			updateData.dnsManagementMode === DnsManagementMode.PLOY_MANAGED &&
			!wasPloyManaged
		) {
			const previousNameservers = await lookupPreviousNameservers(
				existingDomain.domain,
				existingDomain.assignedNameservers,
			);
			if (previousNameservers) {
				updateData.previousNameservers = previousNameservers;
			}
		}
	}

	const [updated] = await db
		.update(tables.organizationDomain)
		.set(updateData)
		.where(eq(tables.organizationDomain.id, domainId))
		.returning();

	let updatedDomain = updated;

	if (provisionZone) {
		await provisionDnsZone(orgId, domainId, updated.domain);

		const provisioned = await db.query.organizationDomain.findFirst({
			where: { id: { eq: domainId } },
		});

		if (provisioned) {
			updatedDomain = provisioned;
		}
	}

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

	await deleteDnsZone(domain);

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

	// Get expected NS from the domain's provider zone
	const expectedNs = (await domainNameservers(domain)).map((ns) =>
		ns.toLowerCase(),
	);

	// Perform DNS NS lookup
	const dns = await import("dns/promises");

	try {
		const nsRecords = await dns.resolveNs(domain.domain);
		const normalizedNsRecords = nsRecords.map((ns) => ns.toLowerCase());

		// Check if ALL expected NS are present (order doesn't matter)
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

			// Delegation has landed, so populate the zone with the records that
			// were configured while it was still pointing elsewhere.
			queueDomainSync(domainId);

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

	// Return assigned NS from the domain, otherwise from the provider zone
	const nameservers = await domainNameservers(domain);

	return c.json({ nameservers });
});

// Re-sync a Ploy-managed domain's records into its authoritative zone
const syncDomainRoute = createRoute({
	method: "post",
	path: "/{orgId}/domains/{domainId}/sync",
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
						message: z.string(),
						domain: organizationDomainSchema.openapi({}),
					}),
				},
			},
			description: "DNS sync completed.",
		},
	},
});

organizationDomains.openapi(syncDomainRoute, async (c) => {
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
			message: "Only Ploy-managed DNS domains can be synced",
		});
	}

	try {
		await syncDomainToProvider(domainId);
	} catch (error) {
		logger.warn("Manual DNS sync failed", { domainId, error: String(error) });

		throw new HTTPException(502, {
			message: "DNS sync failed. Ploy will keep retrying in the background.",
		});
	}

	const synced = await db.query.organizationDomain.findFirst({
		where: { id: { eq: domainId } },
	});

	return c.json({
		message: "DNS records synced successfully",
		domain: synced ?? domain,
	});
});

// Move organization domain to another organization
const moveOrganizationDomainSchema = z.object({
	organizationId: z.string().min(1),
});

const moveOrganizationDomainRoute = createRoute({
	method: "patch",
	path: "/{orgId}/domains/{domainId}/move",
	request: {
		params: z.object({
			orgId: z.string(),
			domainId: z.string(),
		}),
		body: {
			content: {
				"application/json": { schema: moveOrganizationDomainSchema },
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
			description: "Domain moved to the target organization successfully.",
		},
		401: {
			content: {
				"application/json": {
					schema: z.object({ message: z.string() }),
				},
			},
			description: "Unauthorized.",
		},
		403: {
			content: {
				"application/json": {
					schema: z.object({ message: z.string() }),
				},
			},
			description: "No access to the target organization.",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({ message: z.string() }),
				},
			},
			description: "Domain not found.",
		},
	},
});

organizationDomains.openapi(moveOrganizationDomainRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { orgId, domainId } = c.req.param();
	const { organizationId } = c.req.valid("json");

	const userOrgs = await getUserOrganizations(user.id);

	// The user must be an owner or admin of the domain's current organization
	const sourceMembership = userOrgs.find((uo) => uo.organization?.id === orgId);

	if (!sourceMembership || !sourceMembership.organization) {
		throw new HTTPException(404, { message: "Organization not found" });
	}

	if (!canManageOrganization(sourceMembership.role)) {
		throw new HTTPException(403, {
			message:
				"You must be an owner or admin of this organization to move the domain",
		});
	}

	const domain = await db.query.organizationDomain.findFirst({
		where: {
			id: { eq: domainId },
			organizationId: { eq: orgId },
		},
	});

	if (!domain) {
		throw new HTTPException(404, { message: "Domain not found" });
	}

	if (organizationId === orgId) {
		throw new HTTPException(400, {
			message: "Domain is already in this organization",
		});
	}

	// The user must be an owner or admin of the active target organization
	const targetMembership = userOrgs.find(
		(uo) => uo.organization?.id === organizationId,
	);

	if (
		!targetMembership ||
		targetMembership.organization?.status === OrganizationStatus.DELETED
	) {
		throw new HTTPException(403, {
			message: "You do not have access to the target organization",
		});
	}

	if (!canManageOrganization(targetMembership.role)) {
		throw new HTTPException(403, {
			message:
				"You must be an owner or admin of the target organization to move the domain",
		});
	}

	// Organization domains are a paid feature, so the target org must be paid too
	if (!isPaidPlan(targetMembership.organization?.plan)) {
		throw new HTTPException(403, {
			message: "The target organization requires a Pro plan to hold domains",
		});
	}

	// For Ploy-managed DNS the zone must answer for the target organization:
	// self-hosted nameservers are per organization, a managed zone keeps its own.
	let assignedNameservers = domain.assignedNameservers;
	let zoneRef = domain.dnsZoneRef;
	let resetNsVerification = false;

	if (domain.dnsManagementMode === DnsManagementMode.PLOY_MANAGED) {
		const zone = await getDnsProvider(domain.dnsProvider).provisionZone({
			domain: domain.domain,
			organizationId,
			domainId,
		});
		const nameserversChanged =
			!assignedNameservers ||
			assignedNameservers.join(",") !== zone.nameservers.join(",");

		assignedNameservers = zone.nameservers;
		zoneRef = zone.zoneRef;
		resetNsVerification = nameserversChanged;
	}

	const updatedDomain = await db.transaction(async (tx) => {
		// Detach Ploy routing records pointing to projects outside the target org
		const routedRecords = await tx.query.dnsRecord.findMany({
			where: {
				organizationDomainId: { eq: domainId },
				projectId: { isNotNull: true },
			},
			with: { project: true },
		});

		const detachedRecordIds = routedRecords
			.filter((record) => record.project?.organizationId !== organizationId)
			.map((record) => record.id);

		if (detachedRecordIds.length > 0) {
			await tx
				.update(tables.dnsRecord)
				.set({ projectId: null, ployRouting: false })
				.where(inArray(tables.dnsRecord.id, detachedRecordIds));
		}

		const [moved] = await tx
			.update(tables.organizationDomain)
			.set({
				organizationId,
				assignedNameservers,
				dnsZoneRef: zoneRef,
				...(resetNsVerification
					? { nsVerified: false, nsVerifiedAt: null }
					: {}),
			})
			.where(eq(tables.organizationDomain.id, domainId))
			.returning();

		return moved;
	});

	logger.info("Moved organization domain to a new organization", {
		domainId,
		domain: domain.domain,
		fromOrganizationId: orgId,
		toOrganizationId: organizationId,
	});

	return c.json({
		message: "Domain moved successfully",
		domain: updatedDomain,
	});
});

export default organizationDomains;

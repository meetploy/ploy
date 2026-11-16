import { randomBytes } from "crypto";

import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { lookupExternalNameservers } from "@/lib/dns-records.js";
import { requireOrgRoleForMutations } from "@/middleware/organization-role.js";

import { redisClient } from "@meetploy/cache";
import {
	db,
	DnsManagementMode,
	DomainVerificationStatus,
	eq,
	inArray,
	OrganizationStatus,
	tables,
	DnsSyncStatus,
	type DnsProvider,
	findForeignOrganizationDomain,
} from "@meetploy/db";
import {
	getDnsProvider,
	syncDomainToProvider,
	verifyDelegation,
} from "@meetploy/dns";
import { logger } from "@meetploy/logger";
import {
	canManageOrganization,
	isPaidPlan,
	isPlatformHostname,
} from "@meetploy/shared";

import type { ServerTypes } from "@/vars.js";

/** Seconds a domain waits between manual zone syncs. */
const MANUAL_SYNC_COOLDOWN_SECONDS = 30;

export const organizationDomains = new OpenAPIHono<ServerTypes>();
organizationDomains.use("/:orgId/*", requireOrgRoleForMutations());

interface DnsZoneFields {
	dnsProvider: DnsProvider;
	dnsZoneRef: string;
	assignedNameservers: string[];
	dnsSyncStatus: DnsSyncStatus;
	dnsSyncError: null;
}

// Provision the authoritative zone for a Ploy-managed domain and return the
// row fields that point the domain at it: the provider handle plus the
// nameservers the registrar must delegate to. New zones use the platform
// default; existing domains pass their own provider so a domain already
// delegated somewhere is never moved. A provider failure becomes a 502.
async function provisionDnsZone(
	orgId: string,
	domainId: string,
	domain: string,
	providerId?: DnsProvider,
): Promise<DnsZoneFields> {
	try {
		const provider = getDnsProvider(providerId);
		const zone = await provider.provisionZone({
			domain,
			organizationId: orgId,
			domainId,
		});

		return {
			dnsProvider: provider.id,
			dnsZoneRef: zone.zoneRef,
			assignedNameservers: zone.nameservers,
			dnsSyncStatus: DnsSyncStatus.PENDING,
			dnsSyncError: null,
		};
	} catch (error) {
		logger.error("Could not provision DNS for organization domain", {
			orgId,
			domainId,
			domain,
			error: String(error),
		});

		throw new HTTPException(502, {
			message: "Could not set up DNS for this domain. Please try again.",
		});
	}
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

	const zone = await provisionDnsZone(
		domain.organizationId,
		domain.id,
		domain.domain,
		domain.dnsProvider,
	);

	await db
		.update(tables.organizationDomain)
		.set(zone)
		.where(eq(tables.organizationDomain.id, domain.id));

	return zone.assignedNameservers;
}

// Tear down the authoritative zone before the domain row stops pointing at
// it. A failure aborts the change: once the row is gone nothing would retry,
// and the orphaned zone would keep answering for the domain.
async function deleteDnsZone(domain: OrganizationDomainRow): Promise<void> {
	if (!domain.dnsZoneRef) {
		return;
	}

	try {
		await getDnsProvider(domain.dnsProvider).deleteZone(
			domain.dnsZoneRef,
			domain.domain,
		);
	} catch (error) {
		logger.error("Could not delete the DNS zone", {
			domainId: domain.id,
			domain: domain.domain,
			error: String(error),
		});

		throw new HTTPException(502, {
			message: "Could not remove DNS for this domain. Please try again.",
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

	if (isPlatformHostname(domain, process.env)) {
		throw new HTTPException(400, {
			message: "This domain is reserved by the platform",
		});
	}

	if (await findForeignOrganizationDomain(domain, orgId)) {
		throw new HTTPException(409, {
			message:
				"This domain overlaps a domain registered by another organization",
		});
	}

	// Generate verification token
	const verificationToken = `ploy-verify-${randomBytes(16).toString("hex")}`;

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
		})
		.returning();

	// The zone is named after the domain row, so it is provisioned once the row
	// exists. A provider failure rolls the row back rather than leaving a
	// Ploy-managed domain nobody can delegate to.
	let createdDomain = newDomain;
	let nameservers: string[] | undefined;

	if (dnsManagementMode === "ploy_managed") {
		const zone = await provisionDnsZone(
			orgId,
			newDomain.id,
			newDomain.domain,
		).catch(async (error: unknown) => {
			await db
				.delete(tables.organizationDomain)
				.where(eq(tables.organizationDomain.id, newDomain.id));
			throw error;
		});

		nameservers = zone.assignedNameservers;
		// Ploy's own nameservers are left out, so re-adding a domain that is
		// still delegated to Ploy does not record them as the previous host.
		const previousNameservers = await lookupPreviousNameservers(
			newDomain.domain,
			nameservers,
		);

		[createdDomain] = await db
			.update(tables.organizationDomain)
			.set({ ...zone, previousNameservers })
			.where(eq(tables.organizationDomain.id, newDomain.id))
			.returning();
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
			// The zone exists before the row says Ploy serves the domain, so a
			// provider failure leaves the domain exactly as it was.
			if (!wasPloyManaged || !existingDomain.dnsZoneRef) {
				Object.assign(
					updateData,
					await provisionDnsZone(
						orgId,
						domainId,
						existingDomain.domain,
						wasPloyManaged ? existingDomain.dnsProvider : undefined,
					),
				);
			}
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
				updateData.assignedNameservers ?? existingDomain.assignedNameservers,
			);
			if (previousNameservers) {
				updateData.previousNameservers = previousNameservers;
			}
		}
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

	const expectedNs = await domainNameservers(domain);
	const check = await verifyDelegation(domain, expectedNs);

	if (check.status === "verified") {
		return c.json({
			verified: true,
			message:
				"NS records verified successfully. Ploy DNS is now active for this domain.",
			domain: check.domain,
		});
	}

	if (check.status === "mismatch") {
		return c.json({
			verified: false,
			message: `NS records do not point to your assigned Ploy nameservers. Current NS: ${check.nameservers.join(", ")}. Expected: ${expectedNs.join(", ")}`,
		});
	}

	return c.json({
		verified: false,
		message: `Could not resolve NS records for ${domain.domain}. Please update your domain registrar's nameservers to: ${expectedNs.join(", ")}`,
	});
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

	// A manual sync bypasses the failure backoff and spends the DNS API quota
	// every tenant shares, so each domain gets one per cooldown window.
	const claimed = await redisClient.set(
		`dns-sync:manual:${domainId}`,
		"1",
		"EX",
		MANUAL_SYNC_COOLDOWN_SECONDS,
		"NX",
	);
	if (claimed !== "OK") {
		throw new HTTPException(429, {
			message: "DNS was synced moments ago. Please try again shortly.",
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

	if (
		await findForeignOrganizationDomain(domain.domain, organizationId, {
			excludeDomainId: domainId,
		})
	) {
		throw new HTTPException(409, {
			message:
				"This domain overlaps a domain held by another organization, so it cannot be moved",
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

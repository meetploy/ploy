import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import {
	classifyImportCandidates,
	createDnsRecordSchema,
	dmarcOwnershipUpdate,
	dnsRecordNameSchema,
	dnsRecordTypeInputSchema,
	dnsRecordTypeSchema,
	DUPLICATE_DMARC_ERROR,
	findRecordsMissingInPloy,
	getDnsRecordConflict,
	getFlattenCnameError,
	insertDnsRecords,
	lookupExternalNameservers,
	replaceManagedDmarc,
	requiresExclusiveCname,
} from "@/lib/dns-records.js";
import { requireOrgRoleForMutations } from "@/middleware/organization-role.js";

import {
	db,
	DnsManagementMode,
	DnsRecordType,
	eq,
	tables,
	type DnsProvider,
} from "@meetploy/db";
import {
	dnsRecordContentError,
	isDmarcRecord,
	queueDomainSync,
} from "@meetploy/dns";
import { restoreDefaultDmarc } from "@meetploy/email";
import { logger } from "@meetploy/logger";
import { getEdgeCnameTarget } from "@meetploy/shared";
import {
	parseZoneFile,
	scanDnsRecords,
	type ScanResult,
} from "@meetploy/tools/dns-import";

import type { ServerTypes } from "@/vars.js";

export const dnsRecords = new OpenAPIHono<ServerTypes>();
dnsRecords.use("/:orgId/*", requireOrgRoleForMutations());

const dnsRecordSchema = z.object({
	id: z.string(),
	createdAt: z.date(),
	updatedAt: z.date(),
	organizationDomainId: z.string(),
	name: z.string(),
	type: z.enum(["a", "aaaa", "cname", "txt", "mx", "ns", "soa", "srv", "caa"]),
	content: z.string(),
	ttl: z.number(),
	priority: z.number().nullable(),
	flattenCname: z.boolean(),
	ployRouting: z.boolean(),
	projectId: z.string().nullable(),
	branch: z.string().nullable(),
	proxied: z.boolean(),
	emailDomainId: z.string().nullable().openapi({
		description:
			"Set when Ploy Email manages the record for an email domain; such records are rewritten by Ploy.",
	}),
});

const importCandidateSchema = z.object({
	name: z.string(),
	type: dnsRecordTypeSchema,
	content: z.string(),
	ttl: z.number(),
	priority: z.number().nullable(),
	status: z.enum(["new", "exists", "conflict", "invalid"]),
	reason: z.string().nullable(),
});

const importRecordSchema = z.object({
	name: dnsRecordNameSchema,
	type: dnsRecordTypeInputSchema,
	content: z.string().min(1),
	ttl: z.number().min(60).max(86400).default(3600),
	priority: z.number().nullable().optional(),
});

const MAX_IMPORT_RECORDS = 500;
const MAX_ZONE_FILE_RECORDS = 1000;

const updateDnsRecordSchema = z.object({
	content: z.string().min(1).optional(),
	ttl: z.number().min(60).max(86400).optional(),
	priority: z.number().optional(),
	flattenCname: z.boolean().optional(),
	proxied: z.boolean().optional(),
});

const createPloyRouteSchema = z.object({
	subdomain: z
		.string()
		.refine((val) => val === "@" || /^[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(val), {
			message: "Invalid subdomain format. Use '@' for apex domain.",
		}),
	projectId: z.string(),
	branch: z.string().optional(),
});

// Helper to verify user has access to organization
async function verifyOrgAccess(userId: string, orgId: string) {
	const userOrgs = await db.query.userOrganization.findMany({
		where: { userId: { eq: userId } },
		with: { organization: true },
	});

	const userOrg = userOrgs.find((uo) => uo.organization?.id === orgId);
	if (!userOrg || !userOrg.organization) {
		throw new HTTPException(404, { message: "Organization not found" });
	}

	return userOrg;
}

// Helper to verify domain exists and belongs to org
async function verifyDomainAccess(
	orgId: string,
	domainId: string,
	requirePloyManaged = true,
) {
	const domain = await db.query.organizationDomain.findFirst({
		where: {
			id: { eq: domainId },
			organizationId: { eq: orgId },
		},
	});

	if (!domain) {
		throw new HTTPException(404, { message: "Domain not found" });
	}

	if (
		requirePloyManaged &&
		domain.dnsManagementMode !== DnsManagementMode.PLOY_MANAGED
	) {
		throw new HTTPException(400, {
			message: "DNS records can only be managed for Ploy-managed domains",
		});
	}

	return domain;
}

// Reject a record that would break the CNAME rules at its name, or add a
// second DMARC record there
async function assertNoRecordConflict(
	domain: { id: string; dnsProvider: DnsProvider },
	record: {
		name: string;
		type: string;
		content?: string;
		flattenCname: boolean;
	},
	ignoreRecordId?: string,
) {
	const existingAtName = await db.query.dnsRecord.findMany({
		where: {
			organizationDomainId: { eq: domain.id },
			name: { eq: record.name.toLowerCase() },
			...(ignoreRecordId ? { id: { ne: ignoreRecordId } } : {}),
		},
	});
	const conflict = getDnsRecordConflict(
		record,
		existingAtName,
		requiresExclusiveCname(domain),
	);
	if (conflict) {
		throw new HTTPException(409, { message: conflict });
	}
}

function assertValidRecordContent(record: { type: string; content: string }) {
	const contentError = dnsRecordContentError(record);
	if (contentError) {
		throw new HTTPException(400, { message: contentError });
	}
}

// List DNS records for a domain
const listDnsRecordsRoute = createRoute({
	method: "get",
	path: "/{orgId}/domains/{domainId}/records",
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
						records: z.array(dnsRecordSchema.openapi({})),
					}),
				},
			},
			description: "DNS records retrieved successfully.",
		},
	},
});

dnsRecords.openapi(listDnsRecordsRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { orgId, domainId } = c.req.param();
	await verifyOrgAccess(user.id, orgId);
	await verifyDomainAccess(orgId, domainId, false);

	const records = await db.query.dnsRecord.findMany({
		where: { organizationDomainId: { eq: domainId } },
	});

	return c.json({ records });
});

// Create DNS record
const createDnsRecordRoute = createRoute({
	method: "post",
	path: "/{orgId}/domains/{domainId}/records",
	request: {
		params: z.object({
			orgId: z.string(),
			domainId: z.string(),
		}),
		body: {
			content: {
				"application/json": { schema: createDnsRecordSchema },
			},
		},
	},
	responses: {
		201: {
			content: {
				"application/json": {
					schema: z.object({
						record: dnsRecordSchema.openapi({}),
					}),
				},
			},
			description: "DNS record created successfully.",
		},
	},
});

dnsRecords.openapi(createDnsRecordRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { orgId, domainId } = c.req.param();
	const { name, type, content, ttl, priority, flattenCname, proxied } =
		c.req.valid("json");

	await verifyOrgAccess(user.id, orgId);
	const domain = await verifyDomainAccess(orgId, domainId);

	const flattenError = getFlattenCnameError({ name, type, flattenCname });
	if (flattenError) {
		throw new HTTPException(400, { message: flattenError });
	}

	assertValidRecordContent({ type, content });
	await assertNoRecordConflict(domain, { name, type, content, flattenCname });

	const [newRecord] = await insertDnsRecords(domain, [
		{ name, type, content, ttl, priority, flattenCname, proxied },
	]);

	return c.json({ record: newRecord }, 201);
});

// Update DNS record
const updateDnsRecordRoute = createRoute({
	method: "patch",
	path: "/{orgId}/domains/{domainId}/records/{recordId}",
	request: {
		params: z.object({
			orgId: z.string(),
			domainId: z.string(),
			recordId: z.string(),
		}),
		body: {
			content: {
				"application/json": { schema: updateDnsRecordSchema },
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
						record: dnsRecordSchema.openapi({}),
					}),
				},
			},
			description: "DNS record updated successfully.",
		},
	},
});

dnsRecords.openapi(updateDnsRecordRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { orgId, domainId, recordId } = c.req.param();
	const updateData = c.req.valid("json");

	await verifyOrgAccess(user.id, orgId);
	const domain = await verifyDomainAccess(orgId, domainId);

	const existingRecord = await db.query.dnsRecord.findFirst({
		where: {
			id: { eq: recordId },
			organizationDomainId: { eq: domainId },
		},
	});

	if (!existingRecord) {
		throw new HTTPException(404, { message: "DNS record not found" });
	}

	// Validate flattenCname update
	if (
		updateData.flattenCname &&
		(existingRecord.name !== "@" || existingRecord.type !== "cname")
	) {
		throw new HTTPException(400, {
			message: "CNAME flattening is only available for apex CNAME records",
		});
	}

	if (updateData.content !== undefined) {
		assertValidRecordContent({
			type: existingRecord.type,
			content: updateData.content,
		});
	}

	if (updateData.flattenCname !== undefined) {
		await assertNoRecordConflict(
			domain,
			{
				name: existingRecord.name,
				type: existingRecord.type,
				flattenCname: updateData.flattenCname,
			},
			existingRecord.id,
		);
	}

	const next = {
		type: existingRecord.type,
		content: updateData.content ?? existingRecord.content,
	};
	if (updateData.content !== undefined && isDmarcRecord(next)) {
		const others = await db.query.dnsRecord.findMany({
			where: {
				organizationDomainId: { eq: domainId },
				name: { eq: existingRecord.name },
				id: { ne: existingRecord.id },
			},
		});
		const conflict = getDnsRecordConflict(
			{ name: existingRecord.name, ...next },
			others,
		);
		if (conflict === DUPLICATE_DMARC_ERROR) {
			throw new HTTPException(409, { message: conflict });
		}
	}

	// Editing Ploy Email's default DMARC record hands it to the customer, and
	// a customer DMARC record replaces Ploy's default at the same name.
	const ownership = dmarcOwnershipUpdate(existingRecord);
	const updatedRecord = await db.transaction(async (tx) => {
		const [updated] = await tx
			.update(tables.dnsRecord)
			.set({ ...updateData, ...ownership })
			.where(eq(tables.dnsRecord.id, recordId))
			.returning();
		if (isDmarcRecord(updated)) {
			await replaceManagedDmarc(tx, domainId, [updated.name]);
		}
		return updated;
	});

	queueDomainSync(domainId);

	logger.info("DNS record updated", {
		domainId,
		recordId,
		updateData,
		detachedFromEmailDomain: ownership.emailDomainId === null,
	});

	return c.json({
		message: "DNS record updated successfully",
		record: updatedRecord,
	});
});

// Delete DNS record
const deleteDnsRecordRoute = createRoute({
	method: "delete",
	path: "/{orgId}/domains/{domainId}/records/{recordId}",
	request: {
		params: z.object({
			orgId: z.string(),
			domainId: z.string(),
			recordId: z.string(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": { schema: z.object({ message: z.string() }) },
			},
			description: "DNS record deleted successfully.",
		},
	},
});

dnsRecords.openapi(deleteDnsRecordRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { orgId, domainId, recordId } = c.req.param();

	await verifyOrgAccess(user.id, orgId);
	const domain = await verifyDomainAccess(orgId, domainId);

	const record = await db.query.dnsRecord.findFirst({
		where: {
			id: { eq: recordId },
			organizationDomainId: { eq: domainId },
		},
	});

	if (!record) {
		throw new HTTPException(404, { message: "DNS record not found" });
	}

	await db.delete(tables.dnsRecord).where(eq(tables.dnsRecord.id, recordId));

	// An email domain is never left without DMARC: deleting its DMARC record
	// brings back Ploy's default policy.
	if (isDmarcRecord(record)) {
		try {
			await restoreDefaultDmarc(domain, record.name);
		} catch (error) {
			logger.warn("Could not restore the default DMARC record", {
				domainId,
				name: record.name,
				err: error instanceof Error ? error : new Error(String(error)),
			});
		}
	}

	queueDomainSync(domainId);

	logger.info("DNS record deleted", {
		domainId,
		recordId,
		name: record.name,
		type: record.type,
	});

	return c.json({ message: "DNS record deleted successfully" });
});

// Create Ploy routing record (helper endpoint)
const createPloyRouteRoute = createRoute({
	method: "post",
	path: "/{orgId}/domains/{domainId}/records/ploy-route",
	request: {
		params: z.object({
			orgId: z.string(),
			domainId: z.string(),
		}),
		body: {
			content: {
				"application/json": { schema: createPloyRouteSchema },
			},
		},
	},
	responses: {
		201: {
			content: {
				"application/json": {
					schema: z.object({
						record: dnsRecordSchema.openapi({}),
					}),
				},
			},
			description: "Ploy routing record created successfully.",
		},
	},
});

dnsRecords.openapi(createPloyRouteRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { orgId, domainId } = c.req.param();
	const { subdomain, projectId, branch } = c.req.valid("json");

	await verifyOrgAccess(user.id, orgId);
	const domain = await verifyDomainAccess(orgId, domainId);

	// Verify project exists and belongs to org
	const project = await db.query.project.findFirst({
		where: {
			id: { eq: projectId },
			organizationId: { eq: orgId },
		},
		with: {
			repository: true,
		},
	});

	if (!project) {
		throw new HTTPException(404, { message: "Project not found" });
	}

	await assertNoRecordConflict(domain, {
		name: subdomain,
		type: "cname",
		flattenCname: subdomain === "@",
	});

	// Route through the dedicated edge hostname, not the platform apex.
	const customDomainTarget = getEdgeCnameTarget(process.env);

	// Create CNAME record pointing to Ploy handler
	const [newRecord] = await db
		.insert(tables.dnsRecord)
		.values({
			organizationDomainId: domainId,
			name: subdomain.toLowerCase(),
			type: DnsRecordType.CNAME,
			content: customDomainTarget,
			ttl: 3600,
			flattenCname: subdomain === "@",
			ployRouting: true,
			projectId,
			branch: branch ?? project.repository?.defaultBranch ?? null,
			proxied: false,
		})
		.returning();

	queueDomainSync(domainId);

	logger.info("Ploy routing record created", {
		domainId,
		domain: domain.domain,
		subdomain,
		projectId,
		branch,
	});

	return c.json({ record: newRecord }, 201);
});

function scanWarnings(domain: string, scan: ScanResult): string[] {
	const warnings: string[] = [];
	if (scan.nameservers.length === 0) {
		warnings.push(
			`No nameservers other than the Ploy nameservers were found for ${domain}.`,
		);
	}
	if (scan.rejectedNameservers.length > 0) {
		warnings.push(
			`Skipped nameservers with non-public addresses: ${scan.rejectedNameservers.join(", ")}.`,
		);
	}
	if (
		scan.nameservers.length > 0 &&
		(scan.queriedServers === 0 ||
			(scan.totalQueries > 0 && scan.failedQueries === scan.totalQueries))
	) {
		warnings.push(
			"Your current nameservers did not answer. Upload a zone file exported from your DNS provider instead.",
		);
	} else if (scan.failedQueries > 0) {
		warnings.push(
			`${scan.failedQueries} lookups failed, so some records may be missing.`,
		);
	}
	if (scan.truncated) {
		warnings.push("The scan stopped early, so some records may be missing.");
	}
	if (scan.wildcards.length > 0) {
		warnings.push(
			`Wildcard records (${scan.wildcards.map((w) => `${w}.${domain}`).join(", ")}) can't be imported. Answers they produce were left out; add any names you rely on manually.`,
		);
	}
	return warnings;
}

async function listDomainRecords(domainId: string) {
	return await db.query.dnsRecord.findMany({
		where: { organizationDomainId: { eq: domainId } },
	});
}

// Scan the domain's current DNS provider for records to import
const scanImportRoute = createRoute({
	method: "post",
	path: "/{orgId}/domains/{domainId}/records/import/scan",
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
						records: z.array(importCandidateSchema),
						warnings: z.array(z.string()),
					}),
				},
			},
			description:
				"Records found at the domain's current nameservers. Nothing is saved.",
		},
	},
});

dnsRecords.openapi(scanImportRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { orgId, domainId } = c.req.param();
	await verifyOrgAccess(user.id, orgId);
	const domain = await verifyDomainAccess(orgId, domainId);

	const current = await lookupExternalNameservers(
		domain.domain,
		domain.assignedNameservers,
	);
	const nameservers =
		current.length > 0 ? current : (domain.previousNameservers ?? []);

	const scan = await scanDnsRecords(domain.domain, { nameservers });
	const records = classifyImportCandidates(
		await listDomainRecords(domainId),
		scan.records,
		requiresExclusiveCname(domain),
	);

	logger.info("DNS import scan completed", {
		domainId,
		domain: domain.domain,
		nameservers: scan.nameservers,
		found: scan.records.length,
		failedQueries: scan.failedQueries,
	});

	return c.json({
		nameservers: scan.nameservers,
		records,
		warnings: scanWarnings(domain.domain, scan),
	});
});

// Parse an uploaded BIND zone file into records to import
const parseZoneFileRoute = createRoute({
	method: "post",
	path: "/{orgId}/domains/{domainId}/records/import/zone-file",
	request: {
		params: z.object({
			orgId: z.string(),
			domainId: z.string(),
		}),
		body: {
			content: {
				"application/json": {
					schema: z.object({ zoneFile: z.string().min(1).max(1_000_000) }),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						records: z.array(importCandidateSchema),
						warnings: z.array(z.string()),
					}),
				},
			},
			description: "Records parsed from the zone file. Nothing is saved.",
		},
	},
});

dnsRecords.openapi(parseZoneFileRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { orgId, domainId } = c.req.param();
	const { zoneFile } = c.req.valid("json");
	await verifyOrgAccess(user.id, orgId);
	const domain = await verifyDomainAccess(orgId, domainId);

	const parsed = parseZoneFile(zoneFile, domain.domain);
	const warnings = parsed.warnings.slice(0, 50);
	if (parsed.records.length > MAX_ZONE_FILE_RECORDS) {
		warnings.unshift(
			`Only the first ${MAX_ZONE_FILE_RECORDS} of ${parsed.records.length} records are shown.`,
		);
	}

	return c.json({
		records: classifyImportCandidates(
			await listDomainRecords(domainId),
			parsed.records.slice(0, MAX_ZONE_FILE_RECORDS),
			requiresExclusiveCname(domain),
		),
		warnings,
	});
});

// Import selected records
const importRecordsRoute = createRoute({
	method: "post",
	path: "/{orgId}/domains/{domainId}/records/import",
	request: {
		params: z.object({
			orgId: z.string(),
			domainId: z.string(),
		}),
		body: {
			content: {
				"application/json": {
					schema: z.object({
						records: z.array(importRecordSchema).min(1).max(MAX_IMPORT_RECORDS),
					}),
				},
			},
		},
	},
	responses: {
		201: {
			content: {
				"application/json": {
					schema: z.object({
						created: z.array(dnsRecordSchema.openapi({})),
						skipped: z.array(importCandidateSchema),
					}),
				},
			},
			description:
				"Records imported. Duplicates and conflicting records are skipped.",
		},
	},
});

dnsRecords.openapi(importRecordsRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { orgId, domainId } = c.req.param();
	const { records } = c.req.valid("json");
	await verifyOrgAccess(user.id, orgId);
	const domain = await verifyDomainAccess(orgId, domainId);

	const classified = classifyImportCandidates(
		await listDomainRecords(domainId),
		records.map((record) => ({ ...record, priority: record.priority ?? null })),
		requiresExclusiveCname(domain),
	);
	const toCreate = classified.filter((record) => record.status === "new");

	const created = await insertDnsRecords(
		domain,
		toCreate.map((record) => ({
			name: record.name,
			type: record.type,
			content: record.content,
			ttl: record.ttl,
			priority: record.priority ?? undefined,
			flattenCname: false,
			proxied: false,
		})),
	);

	logger.info("DNS records imported", {
		domainId,
		domain: domain.domain,
		created: created.length,
		skipped: classified.length - toCreate.length,
	});

	return c.json(
		{
			created,
			skipped: classified.filter((record) => record.status !== "new"),
		},
		201,
	);
});

// Compare the previous DNS provider with Ploy after the nameserver switch
const missingRecordsRoute = createRoute({
	method: "get",
	path: "/{orgId}/domains/{domainId}/records/import/missing",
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
						checked: z.boolean(),
						previousNameservers: z.array(z.string()),
						missing: z.array(importCandidateSchema),
					}),
				},
			},
			description:
				"Records the previous nameservers still answer that are missing in Ploy.",
		},
	},
});

dnsRecords.openapi(missingRecordsRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { orgId, domainId } = c.req.param();
	await verifyOrgAccess(user.id, orgId);
	const domain = await verifyDomainAccess(orgId, domainId);

	const previousNameservers = domain.previousNameservers ?? [];
	if (previousNameservers.length === 0) {
		return c.json({ checked: false, previousNameservers, missing: [] });
	}

	const scan = await scanDnsRecords(domain.domain, {
		nameservers: previousNameservers,
	});
	const answered =
		scan.queriedServers > 0 && scan.failedQueries < scan.totalQueries;
	if (!answered) {
		return c.json({ checked: false, previousNameservers, missing: [] });
	}

	const ployRecords = await listDomainRecords(domainId);
	const missing = classifyImportCandidates(
		ployRecords,
		findRecordsMissingInPloy(scan.records, ployRecords),
		requiresExclusiveCname(domain),
	);

	return c.json({ checked: true, previousNameservers, missing });
});

export default dnsRecords;

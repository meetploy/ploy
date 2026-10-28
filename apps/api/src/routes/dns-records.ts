import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { requireOrgRoleForMutations } from "@/middleware/organization-role.js";

import { db, DnsManagementMode, DnsRecordType, eq, tables } from "@meetploy/db";
import { queueDomainSync } from "@meetploy/dns";
import { logger } from "@meetploy/logger";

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
});

const createDnsRecordSchema = z.object({
	name: z
		.string()
		.min(1)
		.refine((val) => val === "@" || /^[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(val), {
			message: "Invalid subdomain format. Use '@' for apex domain.",
		}),
	type: z.enum(["a", "aaaa", "cname", "txt", "mx", "ns", "srv", "caa"]),
	content: z.string().min(1),
	ttl: z.number().min(60).max(86400).default(3600),
	priority: z.number().optional(),
	flattenCname: z.boolean().default(false),
	proxied: z.boolean().default(false),
});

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

	// Validate CNAME constraints
	if (type === "cname") {
		// Check if there are existing A/AAAA records at this name
		const existingRecords = await db.query.dnsRecord.findMany({
			where: {
				organizationDomainId: { eq: domainId },
				name: { eq: name.toLowerCase() },
			},
		});

		const hasARecords = existingRecords.some(
			(r) => r.type === "a" || r.type === "aaaa",
		);
		if (hasARecords) {
			throw new HTTPException(409, {
				message:
					"Cannot create CNAME record: A or AAAA records exist at this name",
			});
		}
	}

	// Validate A/AAAA constraints
	if (type === "a" || type === "aaaa") {
		const existingCname = await db.query.dnsRecord.findFirst({
			where: {
				organizationDomainId: { eq: domainId },
				name: { eq: name.toLowerCase() },
				type: { eq: DnsRecordType.CNAME },
			},
		});

		if (existingCname) {
			throw new HTTPException(409, {
				message:
					"Cannot create A/AAAA record: CNAME record exists at this name",
			});
		}
	}

	// Validate flattenCname is only for apex CNAME
	if (flattenCname && (name !== "@" || type !== "cname")) {
		throw new HTTPException(400, {
			message: "CNAME flattening is only available for apex CNAME records",
		});
	}

	// Convert type string to enum
	const typeEnum = type.toLowerCase() as keyof typeof DnsRecordType;
	const dnsRecordType =
		DnsRecordType[typeEnum.toUpperCase() as keyof typeof DnsRecordType];

	const [newRecord] = await db
		.insert(tables.dnsRecord)
		.values({
			organizationDomainId: domainId,
			name: name.toLowerCase(),
			type: dnsRecordType,
			content,
			ttl,
			priority: priority ?? null,
			flattenCname,
			ployRouting: false,
			proxied,
		})
		.returning();

	queueDomainSync(domainId);

	logger.info("DNS record created", {
		domainId,
		domain: domain.domain,
		name: name.toLowerCase(),
		type,
	});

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
	await verifyDomainAccess(orgId, domainId);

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

	const [updatedRecord] = await db
		.update(tables.dnsRecord)
		.set(updateData)
		.where(eq(tables.dnsRecord.id, recordId))
		.returning();

	queueDomainSync(domainId);

	logger.info("DNS record updated", { domainId, recordId, updateData });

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
	await verifyDomainAccess(orgId, domainId);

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

	// Get the custom domain target (handler address)
	const customDomainTarget = process.env.CUSTOM_DOMAIN ?? "ploy.localtest.me";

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

export default dnsRecords;

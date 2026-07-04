import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { db, eq, OrganizationPlan, ProjectStatus, tables } from "@meetploy/db";
import { logger } from "@meetploy/logger";
import { isPaidPlan } from "@meetploy/shared";

import type { ServerTypes } from "@/vars.js";

export const customDomains = new OpenAPIHono<ServerTypes>();

const customDomainSchema = z.object({
	id: z.string(),
	createdAt: z.date(),
	updatedAt: z.date(),
	projectId: z.string(),
	domain: z.string(),
	branch: z.string(),
	verified: z.boolean(),
	verifiedAt: z.date().nullable(),
});

const createCustomDomainSchema = z.object({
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
		}),
	branch: z.string().optional(),
});

const updateCustomDomainSchema = z.object({
	branch: z.string().optional(),
});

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
						domains: z.array(customDomainSchema.openapi({})),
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
						dnsInstructions: z.object({
							type: z.string(),
							name: z.string(),
							value: z.string(),
							ttl: z.string(),
						}),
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

	const userOrgs = await db.query.userOrganization.findMany({
		where: {
			userId: {
				eq: user.id,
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
	});

	if (!project || project.status === ProjectStatus.DELETED) {
		throw new HTTPException(404, {
			message: "Project not found",
		});
	}

	const domains = await db.query.customDomain.findMany({
		where: {
			projectId: {
				eq: projectId,
			},
		},
	});

	return c.json({
		domains,
	});
});

customDomains.openapi(createCustomDomainRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const { projectId } = c.req.param();
	const { domain, branch } = c.req.valid("json");

	const userOrgs = await db.query.userOrganization.findMany({
		where: {
			userId: {
				eq: user.id,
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

	const plan = userOrganization?.organization?.plan ?? OrganizationPlan.FREE;

	if (!isPaidPlan(plan)) {
		throw new HTTPException(403, {
			message: "Custom domains require a Pro plan",
		});
	}

	const existingDomain = await db.query.customDomain.findFirst({
		where: {
			domain: {
				eq: domain.toLowerCase(),
			},
		},
	});

	if (existingDomain) {
		throw new HTTPException(409, {
			message: "This domain is already in use",
		});
	}

	const defaultBranch = project.repository?.defaultBranch ?? "main";
	const targetBranch = branch ?? defaultBranch;

	const existingDomainInProject = await db.query.customDomain.findFirst({
		where: {
			projectId: {
				eq: projectId,
			},
			domain: {
				eq: domain.toLowerCase(),
			},
		},
	});

	if (existingDomainInProject) {
		throw new HTTPException(409, {
			message: "This domain is already configured for this project",
		});
	}

	const existingBranchDomain = await db.query.customDomain.findFirst({
		where: {
			projectId: {
				eq: projectId,
			},
			branch: {
				eq: targetBranch,
			},
		},
	});

	if (existingBranchDomain) {
		throw new HTTPException(409, {
			message: "A custom domain is already configured for this branch",
		});
	}

	const [newDomain] = await db
		.insert(tables.customDomain)
		.values({
			projectId,
			domain: domain.toLowerCase(),
			branch: targetBranch,
			verified: false,
		})
		.returning();

	logger.info("Custom domain created", {
		projectId,
		domain: domain.toLowerCase(),
		branch: targetBranch,
	});

	const customDomainTarget = process.env.CUSTOM_DOMAIN ?? "ploy.localtest.me";

	return c.json(
		{
			domain: newDomain,
			dnsInstructions: {
				type: "CNAME",
				name: domain.toLowerCase(),
				value: customDomainTarget,
				ttl: "3600",
			},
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
	const { branch } = c.req.valid("json");

	const userOrgs = await db.query.userOrganization.findMany({
		where: {
			userId: {
				eq: user.id,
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
	});

	if (!project || project.status === ProjectStatus.DELETED) {
		throw new HTTPException(404, {
			message: "Project not found",
		});
	}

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

	const updateData: Record<string, string> = {};
	if (branch !== undefined) {
		updateData.branch = branch;
	}

	const [updatedDomain] = await db
		.update(tables.customDomain)
		.set(updateData)
		.where(eq(tables.customDomain.id, domainId))
		.returning();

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

	const userOrgs = await db.query.userOrganization.findMany({
		where: {
			userId: {
				eq: user.id,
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
	});

	if (!project || project.status === ProjectStatus.DELETED) {
		throw new HTTPException(404, {
			message: "Project not found",
		});
	}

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

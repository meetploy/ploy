import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { db, encryptSecret, ProjectStatus, tables, eq } from "@meetploy/db";

import type { ServerTypes } from "@/vars.js";
import type {
	ExternalSecretInjectionType,
	ExternalSecretMatchType,
} from "@meetploy/db";

const externalSecretRoutes = new OpenAPIHono<ServerTypes>();

// Helper to verify user has access to project
async function verifyProjectAccess(
	userId: string,
	projectId: string,
): Promise<{ projectId: string; organizationId: string }> {
	const userOrgs = await db.query.userOrganization.findMany({
		where: { userId },
	});

	const orgIds = userOrgs.map((uo) => uo.organizationId);

	const project = await db.query.project.findFirst({
		where: {
			id: projectId,
			organizationId: { in: orgIds },
		},
	});

	if (!project || project.status === ProjectStatus.DELETED) {
		throw new HTTPException(404, { message: "Project not found" });
	}

	return { projectId: project.id, organizationId: project.organizationId };
}

// Helper to verify user has access to an organization
async function verifyOrgAccess(
	userId: string,
	orgId: string,
): Promise<{ organizationId: string }> {
	const userOrg = await db.query.userOrganization.findFirst({
		where: { userId, organizationId: orgId },
	});

	if (!userOrg) {
		throw new HTTPException(403, {
			message: "You do not have access to this organization",
		});
	}

	return { organizationId: orgId };
}

// ============================================================================
// Organization-level external secret routes
// ============================================================================

// List external secrets for an organization
const listOrgExternalSecretsRoute = createRoute({
	method: "get",
	path: "/org/{orgId}/external-secrets",
	request: {
		params: z.object({ orgId: z.string() }),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						externalSecrets: z.array(
							z.object({
								id: z.string(),
								name: z.string(),
								createdAt: z.string(),
								updatedAt: z.string(),
								hasValue: z.boolean(),
								rulesCount: z.number(),
								bindingsCount: z.number(),
								rules: z.array(
									z.object({
										id: z.string(),
										priority: z.number(),
										matchType: z.string(),
										matchValue: z.string(),
										injectionType: z.string(),
										injectionKey: z.string(),
										injectionFormat: z.string().nullable(),
									}),
								),
							}),
						),
					}),
				},
			},
			description: "List of external secrets for the organization",
		},
		401: {
			content: {
				"application/json": {
					schema: z.object({ message: z.string() }),
				},
			},
			description: "Unauthorized",
		},
		403: {
			content: {
				"application/json": {
					schema: z.object({ message: z.string() }),
				},
			},
			description: "Access denied to organization",
		},
	},
});

externalSecretRoutes.openapi(listOrgExternalSecretsRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { orgId } = c.req.param();
	await verifyOrgAccess(user.id, orgId);

	const secrets = await db.query.externalSecret.findMany({
		where: { organizationId: orgId },
		with: {
			rules: true,
			bindings: true,
		},
	});

	return c.json(
		{
			externalSecrets: secrets.map((s) => ({
				id: s.id,
				name: s.name,
				createdAt: s.createdAt.toISOString(),
				updatedAt: s.updatedAt.toISOString(),
				hasValue: !!s.encryptedValue,
				rulesCount: s.rules?.length ?? 0,
				bindingsCount: s.bindings?.length ?? 0,
				rules: (s.rules ?? []).map((r) => ({
					id: r.id,
					priority: r.priority,
					matchType: r.matchType,
					matchValue: r.matchValue,
					injectionType: r.injectionType,
					injectionKey: r.injectionKey,
					injectionFormat: r.injectionFormat,
				})),
			})),
		},
		200,
	);
});

// Create an external secret
const createExternalSecretRoute = createRoute({
	method: "post",
	path: "/org/{orgId}/external-secrets",
	request: {
		params: z.object({ orgId: z.string() }),
		body: {
			content: {
				"application/json": {
					schema: z.object({
						name: z.string().min(1).max(255),
						value: z.string().min(1),
						rules: z
							.array(
								z.object({
									matchType: z.enum(["host", "domain"]),
									matchValue: z.string().min(1),
									injectionType: z.enum([
										"header",
										"query_param",
										"body_param",
									]),
									injectionKey: z.string().min(1),
									injectionFormat: z.string().optional(),
									priority: z.number().int().optional(),
								}),
							)
							.optional(),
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
						id: z.string(),
						name: z.string(),
						createdAt: z.string(),
						rulesCount: z.number(),
					}),
				},
			},
			description: "External secret created",
		},
		401: {
			content: {
				"application/json": {
					schema: z.object({ message: z.string() }),
				},
			},
			description: "Unauthorized",
		},
		403: {
			content: {
				"application/json": {
					schema: z.object({ message: z.string() }),
				},
			},
			description: "Access denied",
		},
	},
});

externalSecretRoutes.openapi(createExternalSecretRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { orgId } = c.req.param();
	await verifyOrgAccess(user.id, orgId);

	const body = c.req.valid("json");
	const encryptedValue = encryptSecret(body.value);

	const [secret] = await db
		.insert(tables.externalSecret)
		.values({
			name: body.name,
			organizationId: orgId,
			encryptedValue,
		})
		.returning();

	if (!secret) {
		throw new HTTPException(500, {
			message: "Failed to create external secret",
		});
	}

	// Create rules if provided
	if (body.rules && body.rules.length > 0) {
		await db.insert(tables.externalSecretRule).values(
			body.rules.map((rule) => ({
				externalSecretId: secret.id,
				matchType: rule.matchType as ExternalSecretMatchType,
				matchValue: rule.matchValue.toLowerCase(),
				injectionType: rule.injectionType as ExternalSecretInjectionType,
				injectionKey: rule.injectionKey,
				injectionFormat: rule.injectionFormat,
				priority: rule.priority ?? 0,
			})),
		);
	}

	return c.json(
		{
			id: secret.id,
			name: secret.name,
			createdAt: secret.createdAt.toISOString(),
			rulesCount: body.rules?.length ?? 0,
		},
		201,
	);
});

// Get a single external secret (value masked)
const getExternalSecretRoute = createRoute({
	method: "get",
	path: "/org/{orgId}/external-secrets/{secretId}",
	request: {
		params: z.object({ orgId: z.string(), secretId: z.string() }),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						id: z.string(),
						name: z.string(),
						createdAt: z.string(),
						updatedAt: z.string(),
						hasValue: z.boolean(),
						rules: z.array(
							z.object({
								id: z.string(),
								priority: z.number(),
								matchType: z.string(),
								matchValue: z.string(),
								injectionType: z.string(),
								injectionKey: z.string(),
								injectionFormat: z.string().nullable(),
							}),
						),
						bindings: z.array(
							z.object({
								id: z.string(),
								projectId: z.string(),
								bindingName: z.string(),
							}),
						),
					}),
				},
			},
			description: "External secret details",
		},
		401: {
			content: {
				"application/json": {
					schema: z.object({ message: z.string() }),
				},
			},
			description: "Unauthorized",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({ message: z.string() }),
				},
			},
			description: "Not found",
		},
	},
});

externalSecretRoutes.openapi(getExternalSecretRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { orgId, secretId } = c.req.param();
	await verifyOrgAccess(user.id, orgId);

	const secret = await db.query.externalSecret.findFirst({
		where: { id: secretId, organizationId: orgId },
		with: { rules: true, bindings: true },
	});

	if (!secret) {
		throw new HTTPException(404, { message: "External secret not found" });
	}

	return c.json(
		{
			id: secret.id,
			name: secret.name,
			createdAt: secret.createdAt.toISOString(),
			updatedAt: secret.updatedAt.toISOString(),
			hasValue: !!secret.encryptedValue,
			rules: (secret.rules ?? []).map((r) => ({
				id: r.id,
				priority: r.priority,
				matchType: r.matchType,
				matchValue: r.matchValue,
				injectionType: r.injectionType,
				injectionKey: r.injectionKey,
				injectionFormat: r.injectionFormat,
			})),
			bindings: (secret.bindings ?? []).map((b) => ({
				id: b.id,
				projectId: b.projectId,
				bindingName: b.bindingName,
			})),
		},
		200,
	);
});

// Update an external secret (name and/or value)
const updateExternalSecretRoute = createRoute({
	method: "patch",
	path: "/org/{orgId}/external-secrets/{secretId}",
	request: {
		params: z.object({ orgId: z.string(), secretId: z.string() }),
		body: {
			content: {
				"application/json": {
					schema: z.object({
						name: z.string().min(1).max(255).optional(),
						value: z.string().min(1).optional(),
					}),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						id: z.string(),
						name: z.string(),
						updatedAt: z.string(),
					}),
				},
			},
			description: "External secret updated",
		},
		401: {
			content: {
				"application/json": {
					schema: z.object({ message: z.string() }),
				},
			},
			description: "Unauthorized",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({ message: z.string() }),
				},
			},
			description: "Not found",
		},
	},
});

externalSecretRoutes.openapi(updateExternalSecretRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { orgId, secretId } = c.req.param();
	await verifyOrgAccess(user.id, orgId);

	const existing = await db.query.externalSecret.findFirst({
		where: { id: secretId, organizationId: orgId },
	});

	if (!existing) {
		throw new HTTPException(404, { message: "External secret not found" });
	}

	const body = c.req.valid("json");
	const updates: Record<string, unknown> = {};
	if (body.name) {
		updates.name = body.name;
	}
	if (body.value) {
		updates.encryptedValue = encryptSecret(body.value);
	}

	if (Object.keys(updates).length === 0) {
		return c.json(
			{
				id: existing.id,
				name: existing.name,
				updatedAt: existing.updatedAt.toISOString(),
			},
			200,
		);
	}

	const [updated] = await db
		.update(tables.externalSecret)
		.set(updates)
		.where(eq(tables.externalSecret.id, secretId))
		.returning();

	if (!updated) {
		throw new HTTPException(500, { message: "Failed to update" });
	}

	return c.json(
		{
			id: updated.id,
			name: updated.name,
			updatedAt: updated.updatedAt.toISOString(),
		},
		200,
	);
});

// Delete an external secret
const deleteExternalSecretRoute = createRoute({
	method: "delete",
	path: "/org/{orgId}/external-secrets/{secretId}",
	request: {
		params: z.object({ orgId: z.string(), secretId: z.string() }),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ success: z.boolean() }),
				},
			},
			description: "Deleted",
		},
		401: {
			content: {
				"application/json": {
					schema: z.object({ message: z.string() }),
				},
			},
			description: "Unauthorized",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({ message: z.string() }),
				},
			},
			description: "Not found",
		},
	},
});

externalSecretRoutes.openapi(deleteExternalSecretRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { orgId, secretId } = c.req.param();
	await verifyOrgAccess(user.id, orgId);

	const existing = await db.query.externalSecret.findFirst({
		where: { id: secretId, organizationId: orgId },
	});

	if (!existing) {
		throw new HTTPException(404, { message: "External secret not found" });
	}

	await db
		.delete(tables.externalSecret)
		.where(eq(tables.externalSecret.id, secretId));

	return c.json({ success: true }, 200);
});

// ============================================================================
// External secret rule routes
// ============================================================================

// Add a rule to an external secret
const addRuleRoute = createRoute({
	method: "post",
	path: "/org/{orgId}/external-secrets/{secretId}/rules",
	request: {
		params: z.object({ orgId: z.string(), secretId: z.string() }),
		body: {
			content: {
				"application/json": {
					schema: z.object({
						matchType: z.enum(["host", "domain"]),
						matchValue: z.string().min(1),
						injectionType: z.enum(["header", "query_param", "body_param"]),
						injectionKey: z.string().min(1),
						injectionFormat: z.string().optional(),
						priority: z.number().int().optional(),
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
						id: z.string(),
						matchType: z.string(),
						matchValue: z.string(),
						injectionType: z.string(),
						injectionKey: z.string(),
						injectionFormat: z.string().nullable(),
						priority: z.number(),
					}),
				},
			},
			description: "Rule created",
		},
		401: {
			content: {
				"application/json": {
					schema: z.object({ message: z.string() }),
				},
			},
			description: "Unauthorized",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({ message: z.string() }),
				},
			},
			description: "External secret not found",
		},
	},
});

externalSecretRoutes.openapi(addRuleRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { orgId, secretId } = c.req.param();
	await verifyOrgAccess(user.id, orgId);

	const secret = await db.query.externalSecret.findFirst({
		where: { id: secretId, organizationId: orgId },
	});

	if (!secret) {
		throw new HTTPException(404, { message: "External secret not found" });
	}

	const body = c.req.valid("json");

	const [rule] = await db
		.insert(tables.externalSecretRule)
		.values({
			externalSecretId: secretId,
			matchType: body.matchType as ExternalSecretMatchType,
			matchValue: body.matchValue.toLowerCase(),
			injectionType: body.injectionType as ExternalSecretInjectionType,
			injectionKey: body.injectionKey,
			injectionFormat: body.injectionFormat,
			priority: body.priority ?? 0,
		})
		.returning();

	if (!rule) {
		throw new HTTPException(500, { message: "Failed to create rule" });
	}

	return c.json(
		{
			id: rule.id,
			matchType: rule.matchType,
			matchValue: rule.matchValue,
			injectionType: rule.injectionType,
			injectionKey: rule.injectionKey,
			injectionFormat: rule.injectionFormat,
			priority: rule.priority,
		},
		201,
	);
});

// Update a rule
const updateRuleRoute = createRoute({
	method: "patch",
	path: "/org/{orgId}/external-secrets/{secretId}/rules/{ruleId}",
	request: {
		params: z.object({
			orgId: z.string(),
			secretId: z.string(),
			ruleId: z.string(),
		}),
		body: {
			content: {
				"application/json": {
					schema: z.object({
						matchType: z.enum(["host", "domain"]).optional(),
						matchValue: z.string().min(1).optional(),
						injectionType: z
							.enum(["header", "query_param", "body_param"])
							.optional(),
						injectionKey: z.string().min(1).optional(),
						injectionFormat: z.string().nullable().optional(),
						priority: z.number().int().optional(),
					}),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						id: z.string(),
						matchType: z.string(),
						matchValue: z.string(),
						injectionType: z.string(),
						injectionKey: z.string(),
						injectionFormat: z.string().nullable(),
						priority: z.number(),
					}),
				},
			},
			description: "Rule updated",
		},
		401: {
			content: {
				"application/json": {
					schema: z.object({ message: z.string() }),
				},
			},
			description: "Unauthorized",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({ message: z.string() }),
				},
			},
			description: "Not found",
		},
	},
});

externalSecretRoutes.openapi(updateRuleRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { orgId, secretId, ruleId } = c.req.param();
	await verifyOrgAccess(user.id, orgId);

	// Verify secret belongs to org
	const secret = await db.query.externalSecret.findFirst({
		where: { id: secretId, organizationId: orgId },
	});

	if (!secret) {
		throw new HTTPException(404, { message: "External secret not found" });
	}

	const existing = await db.query.externalSecretRule.findFirst({
		where: { id: ruleId, externalSecretId: secretId },
	});

	if (!existing) {
		throw new HTTPException(404, { message: "Rule not found" });
	}

	const body = c.req.valid("json");
	const updates: Record<string, unknown> = {};
	if (body.matchType !== undefined) {
		updates.matchType = body.matchType;
	}
	if (body.matchValue !== undefined) {
		updates.matchValue = body.matchValue.toLowerCase();
	}
	if (body.injectionType !== undefined) {
		updates.injectionType = body.injectionType;
	}
	if (body.injectionKey !== undefined) {
		updates.injectionKey = body.injectionKey;
	}
	if (body.injectionFormat !== undefined) {
		updates.injectionFormat = body.injectionFormat;
	}
	if (body.priority !== undefined) {
		updates.priority = body.priority;
	}

	const [updated] = await db
		.update(tables.externalSecretRule)
		.set(updates)
		.where(eq(tables.externalSecretRule.id, ruleId))
		.returning();

	if (!updated) {
		throw new HTTPException(500, { message: "Failed to update rule" });
	}

	return c.json(
		{
			id: updated.id,
			matchType: updated.matchType,
			matchValue: updated.matchValue,
			injectionType: updated.injectionType,
			injectionKey: updated.injectionKey,
			injectionFormat: updated.injectionFormat,
			priority: updated.priority,
		},
		200,
	);
});

// Delete a rule
const deleteRuleRoute = createRoute({
	method: "delete",
	path: "/org/{orgId}/external-secrets/{secretId}/rules/{ruleId}",
	request: {
		params: z.object({
			orgId: z.string(),
			secretId: z.string(),
			ruleId: z.string(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ success: z.boolean() }),
				},
			},
			description: "Rule deleted",
		},
		401: {
			content: {
				"application/json": {
					schema: z.object({ message: z.string() }),
				},
			},
			description: "Unauthorized",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({ message: z.string() }),
				},
			},
			description: "Not found",
		},
	},
});

externalSecretRoutes.openapi(deleteRuleRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { orgId, secretId, ruleId } = c.req.param();
	await verifyOrgAccess(user.id, orgId);

	const secret = await db.query.externalSecret.findFirst({
		where: { id: secretId, organizationId: orgId },
	});

	if (!secret) {
		throw new HTTPException(404, { message: "External secret not found" });
	}

	const existing = await db.query.externalSecretRule.findFirst({
		where: { id: ruleId, externalSecretId: secretId },
	});

	if (!existing) {
		throw new HTTPException(404, { message: "Rule not found" });
	}

	await db
		.delete(tables.externalSecretRule)
		.where(eq(tables.externalSecretRule.id, ruleId));

	return c.json({ success: true }, 200);
});

// ============================================================================
// Project-level external secret binding routes
// ============================================================================

// List external secret bindings for a project
const listExternalSecretBindingsRoute = createRoute({
	method: "get",
	path: "/{id}/external-secret-bindings",
	request: {
		params: z.object({ id: z.string() }),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						bindings: z.array(
							z.object({
								id: z.string(),
								bindingName: z.string(),
								externalSecretId: z.string(),
								externalSecretName: z.string(),
								rulesCount: z.number(),
							}),
						),
					}),
				},
			},
			description: "List of external secret bindings",
		},
		401: {
			content: {
				"application/json": {
					schema: z.object({ message: z.string() }),
				},
			},
			description: "Unauthorized",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({ message: z.string() }),
				},
			},
			description: "Project not found",
		},
	},
});

externalSecretRoutes.openapi(listExternalSecretBindingsRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { id } = c.req.param();
	await verifyProjectAccess(user.id, id);

	const bindings = await db.query.projectExternalSecretBinding.findMany({
		where: { projectId: id },
		with: {
			externalSecret: {
				with: { rules: true },
			},
		},
	});

	return c.json(
		{
			bindings: bindings.map((b) => ({
				id: b.id,
				bindingName: b.bindingName,
				externalSecretId: b.externalSecretId,
				externalSecretName: b.externalSecret?.name ?? "unknown",
				rulesCount: b.externalSecret?.rules?.length ?? 0,
			})),
		},
		200,
	);
});

// Create a project external secret binding
const createExternalSecretBindingRoute = createRoute({
	method: "post",
	path: "/{id}/external-secret-bindings",
	request: {
		params: z.object({ id: z.string() }),
		body: {
			content: {
				"application/json": {
					schema: z.object({
						externalSecretId: z.string(),
						bindingName: z.string().min(1).max(255),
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
						id: z.string(),
						bindingName: z.string(),
						externalSecretId: z.string(),
					}),
				},
			},
			description: "Binding created",
		},
		401: {
			content: {
				"application/json": {
					schema: z.object({ message: z.string() }),
				},
			},
			description: "Unauthorized",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({ message: z.string() }),
				},
			},
			description: "Not found",
		},
	},
});

externalSecretRoutes.openapi(createExternalSecretBindingRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { id } = c.req.param();
	const { organizationId } = await verifyProjectAccess(user.id, id);

	const body = c.req.valid("json");

	// Verify the external secret belongs to the same organization
	const secret = await db.query.externalSecret.findFirst({
		where: { id: body.externalSecretId, organizationId },
	});

	if (!secret) {
		throw new HTTPException(404, {
			message: "External secret not found in this organization",
		});
	}

	const [binding] = await db
		.insert(tables.projectExternalSecretBinding)
		.values({
			projectId: id,
			externalSecretId: body.externalSecretId,
			bindingName: body.bindingName,
		})
		.returning();

	if (!binding) {
		throw new HTTPException(500, { message: "Failed to create binding" });
	}

	return c.json(
		{
			id: binding.id,
			bindingName: binding.bindingName,
			externalSecretId: binding.externalSecretId,
		},
		201,
	);
});

// Delete a project external secret binding
const deleteExternalSecretBindingRoute = createRoute({
	method: "delete",
	path: "/{id}/external-secret-bindings/{bindingId}",
	request: {
		params: z.object({ id: z.string(), bindingId: z.string() }),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ success: z.boolean() }),
				},
			},
			description: "Binding deleted",
		},
		401: {
			content: {
				"application/json": {
					schema: z.object({ message: z.string() }),
				},
			},
			description: "Unauthorized",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({ message: z.string() }),
				},
			},
			description: "Not found",
		},
	},
});

externalSecretRoutes.openapi(deleteExternalSecretBindingRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { id, bindingId } = c.req.param();
	await verifyProjectAccess(user.id, id);

	const existing = await db.query.projectExternalSecretBinding.findFirst({
		where: { id: bindingId, projectId: id },
	});

	if (!existing) {
		throw new HTTPException(404, { message: "Binding not found" });
	}

	await db
		.delete(tables.projectExternalSecretBinding)
		.where(eq(tables.projectExternalSecretBinding.id, bindingId));

	return c.json({ success: true }, 200);
});

export default externalSecretRoutes;

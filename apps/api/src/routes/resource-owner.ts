import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";

import { assertOrganizationManager } from "@/middleware/organization-role.js";
import {
	executionOperatorSelectionSchema,
	runExecutionOperator,
} from "@/services/execution-operator.js";
import { requestResourceOwnerControl } from "@/services/execution-resource-owner-control.js";
import {
	approveResourceOwnerGrant,
	revokeResourceOwnerGrant,
} from "@/services/execution-resource-owner-grants.js";

import { db, ProjectStatus } from "@meetploy/db";
import { executionCanonicalHash } from "@meetploy/sandbox-core";
import { requestSignerPublicContextSchema } from "@meetploy/sandbox-core/request-signer-bindings";
import {
	resourceOwnerGrantSchema,
	resourceOwnerCertificationSchema,
	resourceOwnerPinMetadataSchema,
} from "@meetploy/sandbox-core/resource-owner";

import type { ServerTypes } from "@/vars.js";
import type { Context } from "hono";

const approvedRequestScopes = new WeakMap<
	Request,
	{ organizationId: string; projectId: string; policyStamp: string }
>();

const errorResponse = {
	description: "Authorization, scope or current metadata unavailable",
	content: { "application/json": { schema: z.object({ code: z.string() }) } },
};

const params = z.object({ projectId: z.string().min(1).max(256) });
const pins = z
	.object({
		confirmation: z.string(),
		expectedPolicyRevision: z
			.number()
			.int()
			.positive()
			.max(Number.MAX_SAFE_INTEGER),
		expectedGrantRevision: z
			.number()
			.int()
			.positive()
			.max(Number.MAX_SAFE_INTEGER)
			.nullable(),
	})
	.strict();
const approveBody = pins
	.extend({
		backend: resourceOwnerGrantSchema.shape.backend,
		native: z
			.object({
				accountId: z.string().min(1).max(256),
				organizationId: z.string().min(1).max(256),
			})
			.strict(),
	})
	.strict();
const nativeObservation = z
	.object({
		observedAt: z.number().int(),
		native: z
			.object({ accountId: z.string(), organizationId: z.string() })
			.strict(),
		templateName: z.string(),
		templateSnapshotId: z.string(),
	})
	.strict();
const inspection = z
	.object({
		executionAuthorized: z.literal(false),
		requestSigner: requestSignerPublicContextSchema.nullable(),
		native: nativeObservation.nullable(),
	})
	.strict();
const policy = z.object({
	revision: z.number().int(),
	provider: z.string(),
	sourceKind: z.string(),
	templateName: z.string().nullable(),
	templateSnapshotId: z.string().nullable(),
	disabled: z.boolean(),
});
const errors = {
	400: errorResponse,
	401: errorResponse,
	403: errorResponse,
	404: errorResponse,
	409: errorResponse,
	503: errorResponse,
};
async function owner(c: Context<ServerTypes>, projectId: string) {
	const actor = c.get("user");
	if (!actor) {
		throw new HTTPException(401);
	}
	const project = await db.query.project.findFirst({
		where: { id: projectId, status: { ne: ProjectStatus.DELETED } },
		columns: { id: true, organizationId: true },
	});
	if (!project) {
		throw new HTTPException(404);
	}
	await assertOrganizationManager(actor.id, project.organizationId);
	const currentPolicy = await db.query.sandboxProjectPolicy.findFirst({
		where: { projectId: project.id },
	});
	if (
		currentPolicy &&
		currentPolicy.organizationId !== project.organizationId
	) {
		throw new HTTPException(409);
	}
	const policyStamp = executionCanonicalHash(
		"resource-owner-admin-policy",
		JSON.parse(JSON.stringify(currentPolicy ?? null)),
	);
	const previous = approvedRequestScopes.get(c.req.raw);
	if (
		previous &&
		(previous.organizationId !== project.organizationId ||
			previous.projectId !== project.id ||
			previous.policyStamp !== policyStamp)
	) {
		throw new HTTPException(409);
	}
	approvedRequestScopes.set(c.req.raw, {
		organizationId: project.organizationId,
		projectId: project.id,
		policyStamp,
	});
	return { projectId: project.id, organizationId: project.organizationId };
}
export const resourceOwnerAdminRoutes = new OpenAPIHono<ServerTypes>();
resourceOwnerAdminRoutes.use("*", async (c, next) => {
	c.header("Cache-Control", "no-store");
	await next();
});
resourceOwnerAdminRoutes.openapi(
	createRoute({
		method: "get",
		path: "/{projectId}/sandbox-policy/resource-owner",
		request: {
			params,
			query: z.object({ bindingId: z.string().max(256).optional() }).strict(),
		},
		responses: {
			200: {
				description:
					"Current server-owned metadata, not execution availability",
				content: {
					"application/json": {
						schema: inspection.extend({
							policy: policy.nullable(),
							grant: resourceOwnerGrantSchema.nullable(),
						}),
					},
				},
			},
			...errors,
		},
	}),
	async (c) => {
		const scope = await owner(c, c.req.valid("param").projectId);
		const current = await db.query.sandboxProjectPolicy.findFirst({
			where: { projectId: scope.projectId },
		});
		if (current && current.organizationId !== scope.organizationId) {
			return c.json({ code: "RESOURCE_OWNER_SCOPE_CHANGED" }, 409);
		}
		let observed: z.infer<typeof inspection> = {
			executionAuthorized: false,
			requestSigner: null,
			native: null,
		};
		try {
			observed = inspection.parse(
				await requestResourceOwnerControl(
					scope,
					"inspect",
					c.req.valid("query").bindingId,
				),
			);
		} catch {
			/* Missing genuine observations stay unavailable, never supplied by the caller. */
		}
		if (
			observed.requestSigner &&
			(observed.requestSigner.scope.organizationId !== scope.organizationId ||
				observed.requestSigner.scope.projectId !== scope.projectId)
		) {
			return c.json({ code: "RESOURCE_OWNER_SCOPE_CHANGED" }, 503);
		}
		await owner(c, scope.projectId);
		const stored = current?.provenance?.executionResourceOwnerGrant;
		const grant =
			stored === undefined ? null : resourceOwnerGrantSchema.safeParse(stored);
		if (grant && !grant.success) {
			return c.json({ code: "RESOURCE_OWNER_GRANT_INVALID" }, 503);
		}
		return c.json(
			{
				...observed,
				policy: current
					? {
							revision: current.revision,
							provider: current.provider,
							sourceKind: current.sourceKind,
							templateName: current.templateName,
							templateSnapshotId: current.templateSnapshotId,
							disabled: current.disabledAt !== null,
						}
					: null,
				grant: grant?.data ?? null,
			},
			200,
		);
	},
);
resourceOwnerAdminRoutes.openapi(
	createRoute({
		method: "post",
		path: "/{projectId}/sandbox-policy/resource-owner/approve",
		request: {
			params,
			body: {
				required: true,
				content: { "application/json": { schema: approveBody } },
			},
		},
		responses: {
			200: {
				description: "Explicit authenticated manager grant",
				content: {
					"application/json": {
						schema: z.object({ grant: resourceOwnerGrantSchema }),
					},
				},
			},
			...errors,
		},
	}),
	async (c) => {
		const scope = await owner(c, c.req.valid("param").projectId);
		try {
			return c.json(
				{
					grant: await approveResourceOwnerGrant(c.req.raw, {
						...c.req.valid("json"),
						...scope,
					}),
				},
				200,
			);
		} catch {
			return c.json({ code: "RESOURCE_OWNER_GRANT_DENIED" }, 409);
		}
	},
);
resourceOwnerAdminRoutes.openapi(
	createRoute({
		method: "post",
		path: "/{projectId}/sandbox-policy/resource-owner/revoke",
		request: {
			params,
			body: {
				required: true,
				content: { "application/json": { schema: pins } },
			},
		},
		responses: {
			200: {
				description: "Durable revocation tombstone, not VM erasure",
				content: {
					"application/json": {
						schema: z.object({ grant: resourceOwnerGrantSchema }),
					},
				},
			},
			...errors,
		},
	}),
	async (c) => {
		const scope = await owner(c, c.req.valid("param").projectId);
		try {
			return c.json(
				{
					grant: await revokeResourceOwnerGrant(c.req.raw, {
						...c.req.valid("json"),
						...scope,
					}),
				},
				200,
			);
		} catch {
			return c.json({ code: "RESOURCE_OWNER_GRANT_DENIED" }, 409);
		}
	},
);
resourceOwnerAdminRoutes.openapi(
	createRoute({
		method: "post",
		path: "/{projectId}/sandbox-policy/resource-owner/certification",
		request: {
			params,
			body: {
				required: true,
				content: { "application/json": { schema: z.object({}).strict() } },
			},
		},
		responses: {
			200: {
				description: "Independent current privileged ownership observation",
				content: {
					"application/json": {
						schema: z.object({ certificate: resourceOwnerCertificationSchema }),
					},
				},
			},
			...errors,
		},
	}),
	async (c) => {
		const scope = await owner(c, c.req.valid("param").projectId);
		try {
			const result = z
				.object({ certificate: resourceOwnerCertificationSchema })
				.strict()
				.parse(await requestResourceOwnerControl(scope, "certification"));
			if (
				result.certificate.scope.organizationId !== scope.organizationId ||
				result.certificate.scope.projectId !== scope.projectId
			) {
				throw Error("scope");
			}
			await owner(c, scope.projectId);
			return c.json(result, 200);
		} catch {
			return c.json({ code: "RESOURCE_OWNER_CERTIFICATION_UNAVAILABLE" }, 503);
		}
	},
);
resourceOwnerAdminRoutes.openapi(
	createRoute({
		method: "post",
		path: "/{projectId}/sandbox-policy/resource-owner/pin-metadata",
		request: {
			params,
			body: {
				required: true,
				content: { "application/json": { schema: z.object({}).strict() } },
			},
		},
		responses: {
			200: {
				description:
					"Actual native and server-published controller facts; no asserted logical image",
				content: {
					"application/json": {
						schema: z.object({ pinMetadata: resourceOwnerPinMetadataSchema }),
					},
				},
			},
			...errors,
		},
	}),
	async (c) => {
		const scope = await owner(c, c.req.valid("param").projectId);
		try {
			const result = z
				.object({ pinMetadata: resourceOwnerPinMetadataSchema })
				.strict()
				.parse(await requestResourceOwnerControl(scope, "pin-metadata"));
			if (
				result.pinMetadata.organizationId !== scope.organizationId ||
				result.pinMetadata.projectId !== scope.projectId
			) {
				throw Error("scope");
			}
			await owner(c, scope.projectId);
			return c.json(result, 200);
		} catch {
			return c.json({ code: "RESOURCE_OWNER_PIN_UNAVAILABLE" }, 503);
		}
	},
);
const operatorResponse = z
	.object({
		operation: z.string(),
		mode: z.string(),
		changed: z.boolean(),
		existingExact: z.boolean(),
		organizationId: z.string(),
		projectId: z.string(),
		issuerId: z.string(),
		sourceHead: z.string(),
		descriptorHash: z.string(),
		expectedPolicyRevision: z.number().int(),
		expectedGrantRevision: z.number().int(),
	})
	.strict();
resourceOwnerAdminRoutes.openapi(
	createRoute({
		method: "post",
		path: "/{projectId}/sandbox-policy/resource-owner/enroll",
		request: {
			params,
			body: {
				required: true,
				content: {
					"application/json": { schema: executionOperatorSelectionSchema },
				},
			},
		},
		responses: {
			200: {
				description:
					"Preview or explicitly confirm verified backend enrollment",
				content: { "application/json": { schema: operatorResponse } },
			},
			...errors,
		},
	}),
	async (c) => {
		const scope = await owner(c, c.req.valid("param").projectId);
		try {
			return c.json(
				await runExecutionOperator(
					c.req.raw,
					"enroll",
					scope.projectId,
					c.req.valid("json"),
				),
				200,
			);
		} catch {
			return c.json({ code: "EXECUTION_OPERATOR_DENIED" }, 409);
		}
	},
);
resourceOwnerAdminRoutes.openapi(
	createRoute({
		method: "post",
		path: "/{projectId}/sandbox-policy/resource-owner/pin-registration",
		request: {
			params,
			body: {
				required: true,
				content: {
					"application/json": { schema: executionOperatorSelectionSchema },
				},
			},
		},
		responses: {
			200: {
				description:
					"Preview or explicitly confirm an operator-approved alias/native/controller mapping",
				content: { "application/json": { schema: operatorResponse } },
			},
			...errors,
		},
	}),
	async (c) => {
		const scope = await owner(c, c.req.valid("param").projectId);
		try {
			return c.json(
				await runExecutionOperator(
					c.req.raw,
					"pin-registration",
					scope.projectId,
					c.req.valid("json"),
				),
				200,
			);
		} catch {
			return c.json({ code: "EXECUTION_OPERATOR_DENIED" }, 409);
		}
	},
);

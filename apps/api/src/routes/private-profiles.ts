import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";

import { assertOrganizationManager } from "@/middleware/organization-role.js";

import { db, ProjectStatus } from "@meetploy/db";

import {
	privateProfileErrorCodes,
	privateProfileLaunchSchema,
	privateProfileLeaseMetaSchema,
	privateProfileLeaseSchema,
	privateProfileMetaSchema,
	privateProfileProvisionSchema,
	privateProfileRevocationSchema,
	privateProfileRevokeSchema,
	privateProfileStopSchema,
	privateResourceId,
} from "./private-profile-contract.js";

import type { ServerTypes } from "@/vars.js";

const proofView = z.object({
	proofId: privateResourceId,
	phase: z.string(),
	available: z.boolean(),
	reason: z.string(),
	sourceHash: z.string(),
	leaseId: privateResourceId,
	sandboxId: privateResourceId,
	hardNotAfter: z.number().int().positive(),
});

export type PrivateProfileOperation =
	| "provision"
	| "metadata"
	| "lease"
	| "lease-metadata"
	| "lease-launch"
	| "lease-stop"
	| "revoke"
	| "capabilities"
	| "proof"
	| "proof-metadata";
export type PrivateProfileOperations = (
	action: PrivateProfileOperation,
	scope: { organizationId: string; projectId: string; resourceId?: string },
	input: Record<string, unknown>,
) => Promise<unknown>;
const projectParams = z.object({ projectId: privateResourceId });
const profileParams = projectParams.extend({ profileId: privateResourceId });
const leaseParams = projectParams.extend({ leaseId: privateResourceId });
const connectionParams = projectParams.extend({
	connectionId: privateResourceId,
});
const query = z.object({ organizationId: privateResourceId }).strict();
const errorSchema = z.object({ code: z.string() });
const response = <S extends z.ZodType>(schema: S) => ({
	200: {
		description: "Metadata only; never protected file bytes",
		content: { "application/json": { schema } },
	},
	400: {
		description: "Invalid private request",
		content: { "application/json": { schema: errorSchema } },
	},
	401: { description: "Authentication required" },
	403: { description: "Owner/admin required" },
	404: { description: "Scoped resource not found" },
	409: {
		description: "Lease conflict, expiry or revocation",
		content: { "application/json": { schema: errorSchema } },
	},
	413: { description: "Private request too large" },
	502: {
		description: "Uncertain operation; reconcile, never replay a prompt",
		content: { "application/json": { schema: errorSchema } },
	},
	503: {
		description: "Protection unavailable",
		content: { "application/json": { schema: errorSchema } },
	},
});
async function authorize(
	userId: string | undefined,
	projectId: string,
	organizationId: string,
) {
	if (!userId) {
		throw new HTTPException(401, {
			message: "Platform operator authentication required",
		});
	}
	const project = await db.query.project.findFirst({
		where: {
			id: projectId,
			organizationId,
			status: { ne: ProjectStatus.DELETED },
		},
		columns: { id: true, organizationId: true },
	});
	if (!project) {
		throw new HTTPException(404, {
			message: "Project not found in organization",
		});
	}
	await assertOrganizationManager(userId, project.organizationId);
}
function errorCode(error: unknown): string {
	if (
		error &&
		typeof error === "object" &&
		"code" in error &&
		typeof error.code === "string" &&
		(privateProfileErrorCodes as readonly string[]).includes(error.code)
	) {
		return error.code;
	}
	return "PRIVATE_PROFILE_OPERATION_UNCERTAIN";
}
export function createPrivateProfileRoutes(
	operations: PrivateProfileOperations,
): OpenAPIHono<ServerTypes> {
	const routes = new OpenAPIHono<ServerTypes>({
		defaultHook: (result, c) => {
			if (!result.success) {
				return c.json({ code: "PROFILE_INVALID" }, 400);
			}
			return undefined;
		},
	});
	routes.use("*", async (c, next) => {
		c.header("Cache-Control", "no-store");
		await next();
	});
	routes.use(
		"*",
		bodyLimit({
			maxSize: 100000,
			onError: (c) => c.json({ code: "PROFILE_INVALID" }, 413),
		}),
	);
	const invoke = async (
		action: PrivateProfileOperation,
		userId: string | undefined,
		projectId: string,
		resourceId: string | undefined,
		input: Record<string, unknown>,
	) => {
		const organizationId = String(input.organizationId);
		await authorize(userId, projectId, organizationId);
		if (
			(action === "lease-launch" ||
				action === "lease-stop" ||
				action === "revoke") &&
			input.confirmation !== projectId
		) {
			throw new HTTPException(400, {
				message: "Exact project confirmation required",
			});
		}
		return await operations(
			action,
			{ organizationId, projectId, resourceId },
			input,
		);
	};
	routes.onError((error, c) => {
		if (error instanceof HTTPException) {
			return error.getResponse();
		}
		const code = errorCode(error);
		const status =
			code === "PROFILE_NOT_FOUND" || code === "LEASE_NOT_FOUND"
				? 404
				: code === "PROFILE_INVALID" || code === "LEASE_INVALID"
					? 400
					: code === "PROTECTION_UNAVAILABLE" ||
						  code === "ROOT_EXEC_UNCONFIRMED"
						? 503
						: code === "PRIVATE_PROFILE_OPERATION_UNCERTAIN"
							? 502
							: 409;
		return c.json({ code }, status);
	});
	routes.openapi(
		createRoute({
			method: "post",
			path: "/{projectId}/private-profiles",
			request: {
				params: projectParams,
				body: {
					required: true,
					content: {
						"application/json": { schema: privateProfileProvisionSchema },
					},
				},
			},
			responses: response(privateProfileMetaSchema),
		}),
		async (c) => {
			const value = await invoke(
				"provision",
				c.get("user")?.id,
				c.req.valid("param").projectId,
				undefined,
				c.req.valid("json"),
			);
			return c.json(privateProfileMetaSchema.parse(value), 200);
		},
	);
	routes.openapi(
		createRoute({
			method: "get",
			path: "/{projectId}/private-profiles/{profileId}",
			request: { params: profileParams, query },
			responses: response(privateProfileMetaSchema),
		}),
		async (c) => {
			const p = c.req.valid("param");
			return c.json(
				privateProfileMetaSchema.parse(
					await invoke(
						"metadata",
						c.get("user")?.id,
						p.projectId,
						p.profileId,
						c.req.valid("query"),
					),
				),
				200,
			);
		},
	);
	routes.openapi(
		createRoute({
			method: "post",
			path: "/{projectId}/private-profiles/{profileId}/leases",
			request: {
				params: profileParams,
				body: {
					required: true,
					content: {
						"application/json": { schema: privateProfileLeaseSchema },
					},
				},
			},
			responses: response(privateProfileLeaseMetaSchema),
		}),
		async (c) => {
			const p = c.req.valid("param");
			return c.json(
				privateProfileLeaseMetaSchema.parse(
					await invoke(
						"lease",
						c.get("user")?.id,
						p.projectId,
						p.profileId,
						c.req.valid("json"),
					),
				),
				200,
			);
		},
	);
	routes.openapi(
		createRoute({
			method: "get",
			path: "/{projectId}/execution-leases/{leaseId}",
			request: { params: leaseParams, query },
			responses: response(privateProfileLeaseMetaSchema),
		}),
		async (c) => {
			const p = c.req.valid("param");
			return c.json(
				privateProfileLeaseMetaSchema.parse(
					await invoke(
						"lease-metadata",
						c.get("user")?.id,
						p.projectId,
						p.leaseId,
						c.req.valid("query"),
					),
				),
				200,
			);
		},
	);
	routes.openapi(
		createRoute({
			method: "post",
			path: "/{projectId}/execution-leases/{leaseId}/launch",
			request: {
				params: leaseParams,
				body: {
					required: true,
					content: {
						"application/json": { schema: privateProfileLaunchSchema },
					},
				},
			},
			responses: response(privateProfileLeaseMetaSchema),
		}),
		async (c) => {
			const p = c.req.valid("param");
			return c.json(
				privateProfileLeaseMetaSchema.parse(
					await invoke(
						"lease-launch",
						c.get("user")?.id,
						p.projectId,
						p.leaseId,
						c.req.valid("json"),
					),
				),
				200,
			);
		},
	);
	routes.openapi(
		createRoute({
			method: "post",
			path: "/{projectId}/execution-leases/{leaseId}/stop",
			request: {
				params: leaseParams,
				body: {
					required: true,
					content: {
						"application/json": { schema: privateProfileLaunchSchema },
					},
				},
			},
			responses: response(privateProfileStopSchema),
		}),
		async (c) => {
			const p = c.req.valid("param");
			return c.json(
				privateProfileStopSchema.parse(
					await invoke(
						"lease-stop",
						c.get("user")?.id,
						p.projectId,
						p.leaseId,
						c.req.valid("json"),
					),
				),
				200,
			);
		},
	);
	routes.openapi(
		createRoute({
			method: "post",
			path: "/{projectId}/private-profile-connections/{connectionId}/revoke",
			request: {
				params: connectionParams,
				body: {
					required: true,
					content: {
						"application/json": { schema: privateProfileRevokeSchema },
					},
				},
			},
			responses: response(privateProfileRevocationSchema),
		}),
		async (c) => {
			const p = c.req.valid("param");
			return c.json(
				privateProfileRevocationSchema.parse(
					await invoke(
						"revoke",
						c.get("user")?.id,
						p.projectId,
						p.connectionId,
						c.req.valid("json"),
					),
				),
				200,
			);
		},
	);
	routes.openapi(
		createRoute({
			method: "get",
			path: "/{projectId}/private-profile-capabilities",
			request: { params: projectParams, query },
			responses: response(
				z.object({
					available: z.boolean(),
					reason: z.string(),
					protectionKind: z.literal("root-owned-file"),
					sourceHash: z.string(),
				}),
			),
		}),
		async (c) => {
			const value = await invoke(
				"capabilities",
				c.get("user")?.id,
				c.req.valid("param").projectId,
				undefined,
				c.req.valid("query"),
			);
			return c.json(
				z
					.object({
						available: z.boolean(),
						reason: z.string(),
						protectionKind: z.literal("root-owned-file"),
						sourceHash: z.string(),
					})
					.parse(value),
				200,
			);
		},
	);
	routes.openapi(
		createRoute({
			method: "post",
			path: "/{projectId}/private-profile-proofs/{proofId}/advance",
			request: {
				params: projectParams.extend({ proofId: privateResourceId }),
				body: {
					required: true,
					content: {
						"application/json": {
							schema: z
								.object({
									organizationId: privateResourceId,
									confirmation: privateResourceId,
								})
								.strict(),
						},
					},
				},
			},
			responses: response(proofView),
		}),
		async (c) => {
			const p = c.req.valid("param"),
				input = c.req.valid("json");
			if (input.confirmation !== p.projectId) {
				throw new HTTPException(400, {
					message: "Exact project confirmation required",
				});
			}
			return c.json(
				proofView.parse(
					await invoke(
						"proof",
						c.get("user")?.id,
						p.projectId,
						p.proofId,
						input,
					),
				),
				200,
			);
		},
	);
	routes.openapi(
		createRoute({
			method: "get",
			path: "/{projectId}/private-profile-proofs/{proofId}",
			request: {
				params: projectParams.extend({ proofId: privateResourceId }),
				query,
			},
			responses: response(proofView),
		}),
		async (c) => {
			const p = c.req.valid("param");
			return c.json(
				proofView.parse(
					await invoke(
						"proof-metadata",
						c.get("user")?.id,
						p.projectId,
						p.proofId,
						c.req.valid("query"),
					),
				),
				200,
			);
		},
	);
	return routes;
}

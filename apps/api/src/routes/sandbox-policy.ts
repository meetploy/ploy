import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";

import { assertOrganizationManager } from "@/middleware/organization-role.js";

import { db, ProjectStatus, sql, tables } from "@meetploy/db";
import { preserveResourceOwnerGrantProvenance } from "@meetploy/sandbox-core/resource-owner";
import {
	isPinnedSandboxImage,
	isSandboxCapabilityProfile,
	NATIVE_BOAT_POLICY_DEFAULT_TTL_SECONDS,
	NATIVE_BOAT_POLICY_MACHINE_TYPES,
	NATIVE_BOAT_POLICY_MAX_TTL_SECONDS,
	nativeBoatPolicyLimits,
	sandboxCapabilities,
} from "@meetploy/shared";

import { resourceOwnerAdminRoutes } from "./resource-owner.js";

import type { ServerTypes } from "@/vars.js";
import type { NativeBoatPolicyLimits } from "@meetploy/shared";

export const sandboxPolicyRoutes = new OpenAPIHono<ServerTypes>();
const params = z.object({ projectId: z.string().min(1) });
const profile = z.enum(["isolated", "minimal-supervisor", "task-supervisor"]);
const policySchema = z.object({
	projectId: z.string(),
	organizationId: z.string(),
	provider: z.enum(["docker", "boat"]),
	sourceKind: z.enum(["docker-image", "boat-setup"]),
	image: z.string().nullable(),
	templateName: z.string().nullable(),
	templateSnapshotId: z.string().nullable(),
	capabilityProfile: profile,
	capabilities: z.array(z.string()),
	executionLimits: z
		.object({
			machineType: z.enum(NATIVE_BOAT_POLICY_MACHINE_TYPES),
			ttlSeconds: z.number().int(),
		})
		.nullable(),
	revision: z.number(),
	disabled: z.boolean(),
	verifiedImageIsolation: z.literal(false),
	updatedAt: z.string(),
});
const response = {
	description:
		"Project sandbox recipe (selection is not hardening attestation)",
	content: {
		"application/json": {
			schema: z.object({ policy: policySchema.nullable() }),
		},
	},
};
const error = {
	description: "Unauthorized, missing project or policy conflict",
	content: {
		"application/json": { schema: z.object({ message: z.string() }) },
	},
};
const responses = {
	200: response,
	400: error,
	401: error,
	403: error,
	404: error,
	409: error,
};
const setBody = z
	.object({
		provider: z.literal("docker").default("docker"),
		image: z
			.string()
			.refine(
				isPinnedSandboxImage,
				"An immutable SHA-256 Docker image digest is required",
			),
		capabilityProfile: profile.default("isolated"),
		confirmation: z.string(),
	})
	.strict();
const deleteBody = z
	.object({ confirmation: z.literal("DELETE"), projectId: z.string() })
	.strict();
const executionLimitsBody = z
	.object({
		ttlSeconds: z
			.number()
			.int()
			.min(1)
			.max(NATIVE_BOAT_POLICY_MAX_TTL_SECONDS)
			.optional()
			.openapi({
				description: `Approved native Boat machine lifetime; default ${NATIVE_BOAT_POLICY_DEFAULT_TTL_SECONDS}, at most ${NATIVE_BOAT_POLICY_MAX_TTL_SECONDS}`,
			}),
		machineType: z.enum(NATIVE_BOAT_POLICY_MACHINE_TYPES).optional().openapi({
			description:
				"Approved native Boat machine type; small (default) is 2 vCPU / 4 GB, default is 4 vCPU / 8 GB",
		}),
		confirmation: z.string(),
	})
	.strict()
	.refine(
		(body) => body.ttlSeconds !== undefined || body.machineType !== undefined,
		"Set ttlSeconds, machineType or both",
	);

type StoredPolicy = typeof tables.sandboxProjectPolicy.$inferSelect;

/** Valid stored native Boat bounds, or null (Docker, missing or invalid). */
function nativeExecutionLimits(
	policy: StoredPolicy,
): NativeBoatPolicyLimits | null {
	return policy.provider === "boat" && policy.sourceKind === "boat-setup"
		? nativeBoatPolicyLimits(policy.provenance?.executionLimits)
		: null;
}

function serialize(policy: StoredPolicy): z.infer<typeof policySchema> {
	if (!isSandboxCapabilityProfile(policy.capabilityProfile)) {
		throw new HTTPException(409, {
			message: "Unsupported stored capability profile",
		});
	}
	if (
		(policy.provider !== "docker" && policy.provider !== "boat") ||
		(policy.sourceKind !== "docker-image" && policy.sourceKind !== "boat-setup")
	) {
		throw new HTTPException(409, {
			message: "Unsupported stored runtime provenance",
		});
	}
	return {
		projectId: policy.projectId,
		organizationId: policy.organizationId,
		provider: policy.provider,
		sourceKind: policy.sourceKind,
		image: policy.image,
		templateName: policy.templateName,
		templateSnapshotId: policy.templateSnapshotId,
		capabilityProfile: policy.capabilityProfile,
		capabilities:
			policy.provider === "docker"
				? [...sandboxCapabilities(policy.capabilityProfile)]
				: [],
		executionLimits: nativeExecutionLimits(policy),
		revision: policy.revision,
		disabled: policy.disabledAt !== null,
		verifiedImageIsolation: false as const,
		updatedAt: policy.updatedAt.toISOString(),
	};
}

async function authorize(userId: string | undefined, projectId: string) {
	if (!userId) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}
	const project = await db.query.project.findFirst({
		where: { id: projectId, status: { ne: ProjectStatus.DELETED } },
		columns: { id: true, organizationId: true },
	});
	if (!project) {
		throw new HTTPException(404, { message: "Project not found" });
	}
	await assertOrganizationManager(userId, project.organizationId);
	return project;
}

sandboxPolicyRoutes.openapi(
	createRoute({
		method: "get",
		path: "/{projectId}/sandbox-policy",
		request: { params },
		responses,
	}),
	async (c) => {
		const project = await authorize(
			c.get("user")?.id,
			c.req.valid("param").projectId,
		);
		const policy = await db.query.sandboxProjectPolicy.findFirst({
			where: { projectId: project.id },
		});
		if (policy && policy.organizationId !== project.organizationId) {
			throw new HTTPException(409, {
				message:
					"Policy organization ownership changed; explicit operator reconciliation required",
			});
		}
		return c.json({ policy: policy ? serialize(policy) : null }, 200);
	},
);

sandboxPolicyRoutes.openapi(
	createRoute({
		method: "put",
		path: "/{projectId}/sandbox-policy",
		request: {
			params,
			body: {
				required: true,
				content: { "application/json": { schema: setBody } },
			},
		},
		responses,
	}),
	async (c) => {
		const project = await authorize(
			c.get("user")?.id,
			c.req.valid("param").projectId,
		);
		const input = c.req.valid("json");
		if (input.confirmation !== project.id) {
			throw new HTTPException(400, {
				message:
					"Confirm the exact project ID before changing its sandbox recipe",
			});
		}
		const policy = await db.transaction(async (tx) => {
			await tx.execute(
				sql`SELECT pg_advisory_xact_lock(hashtextextended(${`sandbox-policy:${project.id}`}, 0))`,
			);
			const existing = await tx.query.sandboxProjectPolicy.findFirst({
				where: { projectId: project.id },
			});
			if (existing && existing.organizationId !== project.organizationId) {
				throw new HTTPException(409, {
					message: "Policy organization ownership changed",
				});
			}
			if (
				existing &&
				!existing.disabledAt &&
				existing.image === input.image &&
				existing.capabilityProfile === input.capabilityProfile
			) {
				return existing;
			}
			const values = {
				provider: "docker",
				sourceKind: "docker-image",
				image: input.image,
				templateName: null,
				templateSnapshotId: null,
				provenance: preserveResourceOwnerGrantProvenance(
					null,
					existing?.provenance,
				),
				capabilityProfile: input.capabilityProfile,
				disabledAt: null,
				updatedAt: new Date(),
			};
			const [result] = existing
				? await tx
						.update(tables.sandboxProjectPolicy)
						.set({ ...values, revision: existing.revision + 1 })
						.where(
							sql`${tables.sandboxProjectPolicy.projectId} = ${project.id}`,
						)
						.returning()
				: await tx
						.insert(tables.sandboxProjectPolicy)
						.values({
							...values,
							projectId: project.id,
							organizationId: project.organizationId,
						})
						.returning();
			if (!result) {
				throw new HTTPException(409, {
					message: "Sandbox policy changed concurrently",
				});
			}
			return result;
		});
		c.header("Cache-Control", "no-store");
		return c.json({ policy: serialize(policy) }, 200);
	},
);

sandboxPolicyRoutes.openapi(
	createRoute({
		method: "delete",
		path: "/{projectId}/sandbox-policy",
		request: {
			params,
			body: {
				required: true,
				content: { "application/json": { schema: deleteBody } },
			},
		},
		responses,
	}),
	async (c) => {
		const project = await authorize(
			c.get("user")?.id,
			c.req.valid("param").projectId,
		);
		if (c.req.valid("json").projectId !== project.id) {
			throw new HTTPException(400, { message: "Confirm the exact project ID" });
		}
		const policy = await db.transaction(async (tx) => {
			await tx.execute(
				sql`SELECT pg_advisory_xact_lock(hashtextextended(${`sandbox-policy:${project.id}`}, 0))`,
			);
			const existing = await tx.query.sandboxProjectPolicy.findFirst({
				where: { projectId: project.id },
			});
			if (!existing || existing.organizationId !== project.organizationId) {
				throw new HTTPException(404, { message: "Sandbox policy not found" });
			}
			if (existing.disabledAt) {
				return existing;
			}
			const [result] = await tx
				.update(tables.sandboxProjectPolicy)
				.set({
					disabledAt: new Date(),
					updatedAt: new Date(),
					revision: existing.revision + 1,
				})
				.where(sql`${tables.sandboxProjectPolicy.projectId} = ${project.id}`)
				.returning();
			if (!result) {
				throw new HTTPException(409, {
					message: "Sandbox policy changed concurrently",
				});
			}
			return result;
		});
		return c.json({ policy: serialize(policy) }, 200);
	},
);
sandboxPolicyRoutes.openapi(
	createRoute({
		method: "put",
		path: "/{projectId}/sandbox-policy/execution-limits",
		description:
			"Set the approved TTL and/or machine type of the project's active native Boat recipe (organization owners/admins). Launches may only shorten the TTL and always run on the approved machine type.",
		request: {
			params,
			body: {
				required: true,
				content: { "application/json": { schema: executionLimitsBody } },
			},
		},
		responses,
	}),
	async (c) => {
		const project = await authorize(
			c.get("user")?.id,
			c.req.valid("param").projectId,
		);
		const input = c.req.valid("json");
		if (input.confirmation !== project.id) {
			throw new HTTPException(400, {
				message:
					"Confirm the exact project ID before changing its approved sandbox execution limits",
			});
		}
		const policy = await db.transaction(async (tx) => {
			await tx.execute(
				sql`SELECT pg_advisory_xact_lock(hashtextextended(${`sandbox-policy:${project.id}`}, 0))`,
			);
			const existing = await tx.query.sandboxProjectPolicy.findFirst({
				where: { projectId: project.id },
			});
			if (!existing) {
				throw new HTTPException(404, { message: "Sandbox policy not found" });
			}
			if (existing.organizationId !== project.organizationId) {
				throw new HTTPException(409, {
					message: "Policy organization ownership changed",
				});
			}
			const current = nativeExecutionLimits(existing);
			if (existing.disabledAt || !current) {
				throw new HTTPException(409, {
					message:
						"Approved execution limits apply only to an active native Boat recipe with valid bounds; activate one first",
				});
			}
			const executionLimits: NativeBoatPolicyLimits = {
				machineType: input.machineType ?? current.machineType,
				ttlSeconds: input.ttlSeconds ?? current.ttlSeconds,
			};
			if (
				current.machineType === executionLimits.machineType &&
				current.ttlSeconds === executionLimits.ttlSeconds
			) {
				return existing;
			}
			const [result] = await tx
				.update(tables.sandboxProjectPolicy)
				.set({
					provenance: preserveResourceOwnerGrantProvenance(
						{ ...existing.provenance, executionLimits },
						existing.provenance,
					),
					revision: existing.revision + 1,
					updatedAt: new Date(),
				})
				.where(sql`${tables.sandboxProjectPolicy.projectId} = ${project.id}`)
				.returning();
			if (!result) {
				throw new HTTPException(409, {
					message: "Sandbox policy changed concurrently",
				});
			}
			return result;
		});
		c.header("Cache-Control", "no-store");
		return c.json({ policy: serialize(policy) }, 200);
	},
);
sandboxPolicyRoutes.route("/", resourceOwnerAdminRoutes);

import { createHash, timingSafeEqual } from "node:crypto";

import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";

import { db, ProjectStatus } from "@meetploy/db";
import {
	assertPrivateIdentifier,
	PrivateProfileError,
	type ProfileProvisionInput,
	type ProfileLeaseInput,
} from "@meetploy/sandbox-core";

import { advancePrivateProfileProof } from "./private-profile-proof.js";

import type { createPrivateProfileExecution } from "./private-profile-runtime.js";
import type {
	SandboxRuntime,
	SandboxManager,
	SandboxStore,
} from "@meetploy/sandbox-core";

export function createPrivateProfileControlRoutes(
	execution: ReturnType<typeof createPrivateProfileExecution>,
	context?: PrivateProfileControlContext,
) {
	const routes = new Hono();
	routes.use("*", async (c, next) => {
		const token = process.env.SANDBOX_AUTH_TOKEN?.trim(),
			header = c.req.header("Authorization");
		if (
			!token ||
			!header ||
			!timingSafeEqual(
				createHash("sha256").update(`Bearer ${token}`).digest(),
				createHash("sha256").update(header).digest(),
			)
		) {
			return c.json({ code: "PRIVATE_PLATFORM_AUTH_REQUIRED" }, 401);
		}
		c.header("Cache-Control", "no-store");
		await next();
		return undefined;
	});
	routes.use(
		"*",
		bodyLimit({
			maxSize: 105000,
			onError: (c) => c.json({ code: "PROFILE_INVALID" }, 413),
		}),
	);
	routes.post("/operation", async (c) => {
		const body = await c.req.json<{
			action: string;
			scope: { organizationId: string; projectId: string; resourceId?: string };
			input: Record<string, unknown>;
		}>();
		if (!body.scope || !body.input || typeof body.input !== "object") {
			throw new PrivateProfileError("PROFILE_INVALID");
		}
		const scope = body.scope;
		assertPrivateIdentifier(scope.organizationId);
		assertPrivateIdentifier(scope.projectId);
		if (scope.resourceId !== undefined) {
			assertPrivateIdentifier(scope.resourceId);
		}
		const project = await db.query.project.findFirst({
			where: {
				id: scope.projectId,
				organizationId: scope.organizationId,
				status: { ne: ProjectStatus.DELETED },
			},
			columns: { id: true },
		});
		if (!project) {
			return c.json({ code: "PROFILE_NOT_FOUND" }, 404);
		}
		const input = body.input,
			resource = scope.resourceId ?? "";
		switch (body.action) {
			case "proof": {
				if (input.confirmation !== scope.projectId || !context) {
					throw new PrivateProfileError("PROFILE_INVALID");
				}
				return c.json(
					await advancePrivateProfileProof(
						execution,
						context.runtime,
						context.manager,
						context.store,
						scope,
						resource,
					),
				);
			}
			case "proof-metadata": {
				const row = await db.query.privateProfileProtectionEvidence.findFirst({
					where: {
						id: resource,
						projectId: scope.projectId,
						organizationId: scope.organizationId,
					},
				});
				if (!row) {
					throw new PrivateProfileError("PROFILE_NOT_FOUND");
				}
				const state = row.observations;
				return c.json({
					proofId: row.id,
					phase: String(state.phase),
					available: state.kind === "hosted-kernel-and-absolute-expiry",
					reason:
						typeof state.reason === "string"
							? state.reason
							: "HOSTED_PROOF_IN_PROGRESS",
					sourceHash: row.sourceHash,
					leaseId: String(state.leaseId),
					sandboxId: String(state.sandboxId),
					hardNotAfter: Number(state.hardNotAfter),
				});
			}
			case "capabilities":
				return c.json(await execution.capability(scope.projectId));
			case "provision":
				return c.json(
					await execution.service.provision({
						...input,
						projectId: scope.projectId,
						organizationId: scope.organizationId,
					} as unknown as ProfileProvisionInput),
				);
			case "metadata":
				return c.json(
					await execution.service.metadata(scope.projectId, resource),
				);
			case "lease":
				return c.json(
					await execution.service.reserve(
						scope.projectId,
						resource,
						input as unknown as ProfileLeaseInput,
					),
				);
			case "lease-metadata":
				return c.json(
					await execution.service.leaseMetadata(scope.projectId, resource),
				);
			case "lease-launch":
			case "lease-stop": {
				if (
					input.confirmation !== scope.projectId ||
					typeof input.sandboxConfirmation !== "string"
				) {
					throw new PrivateProfileError("LEASE_INVALID");
				}
				return c.json(
					body.action === "lease-launch"
						? await execution.service.launch(
								scope.projectId,
								resource,
								input.sandboxConfirmation,
							)
						: await execution.service.stop(
								scope.projectId,
								resource,
								input.sandboxConfirmation,
							),
				);
			}
			case "revoke": {
				if (
					input.confirmation !== scope.projectId ||
					typeof input.ownerId !== "string" ||
					typeof input.version !== "number"
				) {
					throw new PrivateProfileError("PROFILE_INVALID");
				}
				return c.json(
					await execution.service.revoke(
						{
							projectId: scope.projectId,
							organizationId: scope.organizationId,
							ownerId: input.ownerId,
							connectionId: resource,
						},
						input.version,
					),
				);
			}
			default:
				throw new PrivateProfileError("PROFILE_INVALID");
		}
	});
	routes.onError((error, c) => {
		const code =
			error instanceof PrivateProfileError
				? error.code
				: "PRIVATE_PROFILE_OPERATION_UNCERTAIN";
		return c.json(
			{ code },
			code === "PROFILE_NOT_FOUND" || code === "LEASE_NOT_FOUND"
				? 404
				: code === "PROTECTION_UNAVAILABLE" || code === "ROOT_EXEC_UNCONFIRMED"
					? 503
					: code === "PROFILE_INVALID" || code === "LEASE_INVALID"
						? 400
						: code === "PRIVATE_PROFILE_OPERATION_UNCERTAIN"
							? 502
							: 409,
		);
	});
	return routes;
}
export interface PrivateProfileControlContext {
	runtime: SandboxRuntime;
	manager: SandboxManager;
	store: SandboxStore;
}

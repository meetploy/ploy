import { createHash, randomUUID, timingSafeEqual } from "node:crypto";

import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";

import {
	db,
	OrganizationStatus,
	ProjectStatus,
	shortid,
	sql,
	tables,
} from "@meetploy/db";
import { preserveResourceOwnerGrantProvenance } from "@meetploy/sandbox-core/resource-owner";
import { isNativeBoatPolicyTtl } from "@meetploy/shared";

import { createBoatRecipeMaintenanceRoutes } from "./boat-recipe-maintenance-routes.js";
import {
	advanceBoatRecipe,
	boatRecipeProvenance,
	BOAT_RECIPE_MAX_MS,
	BoatRecipeError,
	planBoatSetupRecipe,
	cleanupBoatRecipe,
} from "./boat-recipe.js";
import { createBoatApi } from "./boat-runtime.js";
import { projectGuestSetupDiagnostic } from "./boat-setup-diagnostic.js";

import type { BoatRecipeState, BoatSetupRecipe } from "./boat-recipe.js";
import type { BoatApi } from "@boatdev/sdk";
import type { Context } from "hono";

type Operation = typeof tables.sandboxRecipeOperation.$inferSelect;
const table = tables.sandboxRecipeOperation;

export function recipeOperationView(row: Operation) {
	const state = row.state as unknown as BoatRecipeState;
	const recipe = row.recipe as unknown as BoatSetupRecipe;
	return {
		id: row.id,
		organizationId: row.organizationId,
		projectId: row.projectId,
		provider: "boat",
		sourceKind: "boat-setup",
		phase: row.phase,
		sourceDigest: row.sourceDigest,
		errorCode: row.errorCode,
		primaryFailure: primaryFailureView(row),
		cleanupErrorCode:
			state.cleanupErrorCode === "boat_provider_retryable" ||
			state.cleanupErrorCode ===
				"boat_recipe_cleanup_requires_reconciled_sandbox"
				? state.cleanupErrorCode
				: null,
		expiresAt: row.expiresAt.toISOString(),
		templateName: state.templateName,
		templateSnapshotId: state.snapshotId ?? null,
		provenance:
			row.phase === "ready" ? boatRecipeProvenance(recipe, state) : null,
		machineCleanup: state.machineDeleted
			? "completed"
			: state.cleanupOperationId
				? "pending"
				: "not-started",
		verifiedIsolation: false,
	};
}

async function assertProject(organizationId: string, projectId: string) {
	const project = await db.query.project.findFirst({
		where: {
			id: projectId,
			organizationId,
			status: { ne: ProjectStatus.DELETED },
			organization: { status: { ne: OrganizationStatus.DELETED } },
		},
		columns: { id: true },
	});
	if (!project) {
		throw new HTTPException(404, {
			message: "Recipe project not found in organization",
		});
	}
}

/**
 * Condition on the project of the operation being updated. Requests only step
 * operations of live projects; the cleanup of deleted projects only steps the
 * others, so neither can continue the other's operation.
 */
function projectCondition(deleted: boolean) {
	return deleted
		? sql`EXISTS (SELECT 1 FROM ${tables.project} WHERE ${tables.project.id} = ${table.projectId} AND ${tables.project.status} = ${ProjectStatus.DELETED})`
		: sql`EXISTS (SELECT 1 FROM ${tables.project} JOIN ${tables.organization} ON ${tables.organization.id} = ${tables.project.organizationId} WHERE ${tables.project.id} = ${table.projectId} AND ${tables.project.status} <> ${ProjectStatus.DELETED} AND ${tables.organization.status} <> ${OrganizationStatus.DELETED})`;
}

function scope(value: unknown): { organizationId: string; projectId: string } {
	if (
		!value ||
		typeof value !== "object" ||
		!("organizationId" in value) ||
		!("projectId" in value) ||
		typeof value.organizationId !== "string" ||
		typeof value.projectId !== "string" ||
		!/^[A-Za-z0-9_-]{1,128}$/.test(value.organizationId) ||
		!/^[A-Za-z0-9_-]{1,128}$/.test(value.projectId)
	) {
		throw new HTTPException(400, { message: "Invalid recipe scope" });
	}
	return { organizationId: value.organizationId, projectId: value.projectId };
}

function requireProvider() {
	if (process.env.SANDBOX_PROVIDER !== "boat") {
		throw new HTTPException(409, {
			message: "Native recipes require the Boat provider",
		});
	}
}

export function createBoatRecipeRoutes(options: { api?: BoatApi } = {}) {
	const routes = new Hono();
	routes.use("*", async (c, next) => {
		const token = process.env.SANDBOX_AUTH_TOKEN?.trim();
		const supplied = c.req.header("Authorization");
		if (
			!token ||
			!supplied ||
			!timingSafeEqual(
				createHash("sha256").update(`Bearer ${token}`).digest(),
				createHash("sha256").update(supplied).digest(),
			)
		) {
			throw new HTTPException(401, {
				message: "Platform recipe authorization required",
			});
		}
		c.header("Cache-Control", "no-store");
		await next();
	});
	routes.use("*", bodyLimit({ maxSize: 8 * 1024 * 1024 }));
	routes.route(
		"/",
		createBoatRecipeMaintenanceRoutes({
			api: () => options.api ?? createBoatApi(),
			operationView: recipeOperationView,
		}),
	);
	routes.post("/prepare", async (c) => {
		requireProvider();
		const body = await c.req.json<Record<string, unknown>>();
		const owner = scope(body);
		await assertProject(owner.organizationId, owner.projectId);
		if (
			typeof body.idempotencyKey !== "string" ||
			!/^[A-Za-z0-9_-]{8,128}$/.test(body.idempotencyKey) ||
			body.confirmation !== owner.projectId
		) {
			throw new HTTPException(400, {
				message: "Exact project confirmation and idempotency key required",
			});
		}
		const row = await db.transaction(async (tx) => {
			await tx.execute(
				sql`SELECT pg_advisory_xact_lock(hashtextextended(${`boat-recipe:${owner.projectId}`}, 0))`,
			);
			// Holds off a concurrent deletion until this operation is visible to
			// the cleanup that has to settle it.
			const { rows: live } = await tx.execute(
				sql`SELECT 1 FROM ${tables.project} JOIN ${tables.organization} ON ${tables.organization.id} = ${tables.project.organizationId} WHERE ${tables.project.id} = ${owner.projectId} AND ${tables.project.organizationId} = ${owner.organizationId} AND ${tables.project.status} <> ${ProjectStatus.DELETED} AND ${tables.organization.status} <> ${OrganizationStatus.DELETED} FOR SHARE`,
			);
			if (live.length === 0) {
				throw new HTTPException(404, {
					message: "Recipe project not found in organization",
				});
			}
			const existing = await tx.query.sandboxRecipeOperation.findFirst({
				where: {
					organizationId: owner.organizationId,
					projectId: owner.projectId,
					idempotencyKey: body.idempotencyKey as string,
				},
			});
			const recipe: BoatSetupRecipe = {
				...owner,
				operationId: existing?.id ?? shortid(),
				sourceKind: body.sourceKind as "boat-setup",
				setupScript: body.setupScript as string,
				sourceDigest: body.sourceDigest as string,
				runtimeBundleDigest: body.runtimeBundleDigest as string,
				cliVersions: body.cliVersions as Record<string, string>,
				artifacts: body.artifacts as BoatSetupRecipe["artifacts"],
				boatOrg: process.env.BOAT_ORG?.trim() || "personal",
			};
			const state = planBoatSetupRecipe(
				recipe,
				existing?.createdAt.getTime() ?? Date.now(),
			);
			if (existing) {
				if (existing.recipeHash !== state.recipeHash) {
					throw new HTTPException(409, {
						message:
							"Recipe idempotency key was used for different source bytes or scope",
					});
				}
				return existing;
			}
			const active = await tx.query.sandboxRecipeOperation.findFirst({
				where: {
					projectId: owner.projectId,
					phase: { in: ["pending", "setup", "snapshot"] },
				},
			});
			if (active) {
				throw new HTTPException(409, {
					message:
						"A recipe operation already owns this project; advance or reconcile it first",
				});
			}
			const [created] = await tx
				.insert(table)
				.values({
					id: recipe.operationId,
					...owner,
					idempotencyKey: body.idempotencyKey as string,
					recipeHash: state.recipeHash,
					sourceDigest: recipe.sourceDigest,
					recipe: recipe as unknown as Record<string, unknown>,
					state: state as unknown as Record<string, unknown>,
					expiresAt: new Date(state.acceptedAt + BOAT_RECIPE_MAX_MS),
				})
				.returning();
			if (!created) {
				throw new HTTPException(409, { message: "Recipe admission failed" });
			}
			return created;
		});
		return c.json({ operation: recipeOperationView(row) }, 200);
	});

	routes.get("/:operationId", async (c) => {
		const owner = scope({
			organizationId: c.req.query("organizationId"),
			projectId: c.req.query("projectId"),
		});
		await assertProject(owner.organizationId, owner.projectId);
		const row = await db.query.sandboxRecipeOperation.findFirst({
			where: { id: c.req.param("operationId"), ...owner },
		});
		if (!row) {
			throw new HTTPException(404, { message: "Recipe operation not found" });
		}
		return c.json({ operation: recipeOperationView(row) }, 200);
	});

	routes.post("/:operationId/advance", async (c) => {
		requireProvider();
		const body = await c.req.json<Record<string, unknown>>();
		const owner = scope(body);
		await assertProject(owner.organizationId, owner.projectId);
		if (body.confirmation !== owner.projectId) {
			throw new HTTPException(400, { message: "Confirm exact recipe project" });
		}
		const row = await db.query.sandboxRecipeOperation.findFirst({
			where: { id: c.req.param("operationId"), ...owner },
		});
		if (!row) {
			throw new HTTPException(404, { message: "Recipe operation not found" });
		}
		if (["ready", "failed"].includes(row.phase)) {
			return c.json({ operation: recipeOperationView(row) }, 200);
		}
		const saved = await mutateRecipeOperation(
			row,
			options.api ?? createBoatApi(),
			false,
		);
		return c.json({ operation: recipeOperationView(saved) }, 200);
	});

	routes.post("/:operationId/cleanup", async (c) => {
		requireProvider();
		const body = await c.req.json<Record<string, unknown>>();
		const owner = scope(body);
		await assertProject(owner.organizationId, owner.projectId);
		if (
			body.confirmation !== owner.projectId ||
			body.cleanupConfirmation !== "DELETE"
		) {
			throw new HTTPException(400, {
				message:
					"Confirm exact project and DELETE to clean up the owned builder machine",
			});
		}
		const row = await db.query.sandboxRecipeOperation.findFirst({
			where: { id: c.req.param("operationId"), ...owner },
		});
		if (!row) {
			throw new HTTPException(404, { message: "Recipe operation not found" });
		}
		const saved = await mutateRecipeOperation(
			row,
			options.api ?? createBoatApi(),
			true,
		);
		return c.json({ operation: recipeOperationView(saved) }, 200);
	});

	const activate = async (c: Context, isGuarded: boolean) => {
		requireProvider();
		const body = await c.req.json<Record<string, unknown>>();
		const owner = scope(body);
		const { expectedRevision } = body;
		if (
			isGuarded
				? !Number.isSafeInteger(expectedRevision) ||
					Number(expectedRevision) < 1
				: expectedRevision !== undefined
		) {
			throw new HTTPException(400, {
				message:
					"activate-expected requires a positive expectedRevision, and only it accepts one",
			});
		}
		await assertProject(owner.organizationId, owner.projectId);
		if (body.confirmation !== owner.projectId) {
			throw new HTTPException(400, {
				message:
					"Confirm exact project ID to select its native software recipe",
			});
		}
		const row = await db.query.sandboxRecipeOperation.findFirst({
			where: { id: c.req.param("operationId"), ...owner, phase: "ready" },
		});
		if (!row) {
			throw new HTTPException(409, {
				message: "A completed platform-owned recipe operation is required",
			});
		}
		const policy = await activateNativeRecipe(
			row,
			options.api ?? createBoatApi(),
			isGuarded ? Number(expectedRevision) : undefined,
		);
		return c.json(
			{
				operation: recipeOperationView(row),
				policy: {
					provider: policy.provider,
					sourceKind: policy.sourceKind,
					image: policy.image,
					templateName: policy.templateName,
					templateSnapshotId: policy.templateSnapshotId,
					capabilityProfile: policy.capabilityProfile,
					revision: policy.revision,
					executionLimits: policy.provenance?.executionLimits,
					verifiedImageIsolation: false,
				},
			},
			200,
		);
	};
	routes.post("/:operationId/activate", async (c) => await activate(c, false));
	// A path of its own: a service from before it answers 404 instead of
	// activating without the condition.
	routes.post(
		"/:operationId/activate-expected",
		async (c) => await activate(c, true),
	);

	routes.onError((error, c) => {
		if (error instanceof HTTPException) {
			return error.getResponse();
		}
		if (error instanceof BoatRecipeError) {
			return c.json({ message: error.code }, 400);
		}
		return c.json(
			{
				message:
					"Recipe operation failed; no source or provider credentials are included in this response",
			},
			500,
		);
	});
	return routes;
}

export async function mutateRecipeOperation(
	row: Operation,
	api: BoatApi,
	cleanup: boolean,
	projectDeleted = false,
): Promise<Operation> {
	const leaseOwner = randomUUID();
	const [leased] = await db
		.update(table)
		.set({ leaseOwner, leaseUntil: new Date(Date.now() + 60_000) })
		.where(
			sql`${table.id} = ${row.id} AND ${table.organizationId} = ${row.organizationId} AND ${table.projectId} = ${row.projectId} AND ${table.phase} = ${row.phase} AND (${table.leaseUntil} IS NULL OR ${table.leaseUntil} < now()) AND ${projectCondition(projectDeleted)}`,
		)
		.returning();
	if (!leased) {
		throw new HTTPException(409, {
			message: "Recipe step already in flight; poll and retry",
		});
	}
	let state = leased.state as unknown as BoatRecipeState;
	const originalErrorCode = row.phase === "failed" ? row.errorCode : null;
	let errorCode: string | null = cleanup ? originalErrorCode : null;
	let failed = cleanup && row.phase !== "ready";
	try {
		state = await (cleanup ? cleanupBoatRecipe : advanceBoatRecipe)(
			api,
			leased.recipe as unknown as BoatSetupRecipe,
			state,
		);
		if (cleanup) {
			state = { ...state, cleanupErrorCode: null };
		}
		if (failed) {
			errorCode ??= "boat_recipe_cancelled";
		}
	} catch (error) {
		failed = failed || error instanceof BoatRecipeError;
		const code =
			error instanceof BoatRecipeError ? error.code : "boat_provider_retryable";
		if (cleanup) {
			state = {
				...state,
				cleanupErrorCode:
					code === "boat_recipe_cleanup_requires_reconciled_sandbox"
						? code
						: "boat_provider_retryable",
			};
			errorCode = originalErrorCode ?? code;
		} else {
			errorCode = code;
			if (
				error instanceof BoatRecipeError &&
				error.primaryFailure &&
				state.primaryFailure === undefined
			) {
				const primaryFailure = primaryFailureView({
					...leased,
					state: { primaryFailure: error.primaryFailure },
				});
				if (primaryFailure) {
					state = { ...state, primaryFailure };
				}
			}
		}
	}
	const [saved] = await db
		.update(table)
		.set({
			state: state as unknown as Record<string, unknown>,
			phase: failed ? "failed" : state.phase,
			errorCode,
			leaseOwner: null,
			leaseUntil: null,
			updatedAt: new Date(),
		})
		.where(
			sql`${table.id} = ${row.id} AND ${table.leaseOwner} = ${leaseOwner} AND ${table.leaseUntil} > now()`,
		)
		.returning();
	if (!saved) {
		throw new HTTPException(409, {
			message:
				"Recipe lease expired; reconcile provider state before advancing",
		});
	}
	return saved;
}

/**
 * With `expectedRevision` the policy changes only if that is still its revision,
 * compared under the lock every policy writer takes.
 */
async function activateNativeRecipe(
	row: Operation,
	api: BoatApi,
	expectedRevision?: number,
) {
	const recipe = row.recipe as unknown as BoatSetupRecipe;
	const state = row.state as unknown as BoatRecipeState;
	const provenance = boatRecipeProvenance(recipe, state);
	if (
		recipe.organizationId !== row.organizationId ||
		recipe.projectId !== row.projectId ||
		recipe.operationId !== row.id ||
		recipe.sourceDigest !== row.sourceDigest ||
		state.recipeHash !== row.recipeHash
	) {
		throw new HTTPException(409, {
			message: "Recipe operation provenance does not match its project",
		});
	}
	const { snapshot } = await api.getNamedSnapshot(
		{ name: provenance.templateName },
		{ signal: AbortSignal.timeout(20_000) },
	);
	if (
		snapshot.status !== "ready" ||
		snapshot.snapshotId !== provenance.templateSnapshotId ||
		snapshot.sourceSandboxId !== provenance.sourceSandboxId
	) {
		throw new HTTPException(409, {
			message:
				"Native template changed or no longer matches its prepared source",
		});
	}
	return await db.transaction(async (tx) => {
		await tx.execute(
			sql`SELECT pg_advisory_xact_lock(hashtextextended(${`sandbox-policy:${row.projectId}`}, 0))`,
		);
		const currentProject = await tx.query.project.findFirst({
			where: {
				id: row.projectId,
				organizationId: row.organizationId,
				status: { ne: ProjectStatus.DELETED },
			},
			columns: { id: true },
		});
		if (!currentProject) {
			throw new HTTPException(409, {
				message: "Recipe project ownership changed",
			});
		}
		const existing = await tx.query.sandboxProjectPolicy.findFirst({
			where: { projectId: row.projectId },
		});
		if (existing && existing.organizationId !== row.organizationId) {
			throw new HTTPException(409, {
				message: "Sandbox policy organization ownership changed",
			});
		}
		if (
			expectedRevision !== undefined &&
			existing?.revision !== expectedRevision
		) {
			throw new HTTPException(409, {
				message: "Sandbox policy is not at the expected revision",
			});
		}
		const existingLimits = existing?.provenance?.executionLimits as
			| Record<string, unknown>
			| undefined;
		// The approved TTL is a per-project owner/admin decision, not part of the
		// recipe: reactivating new software keeps a valid stored value and only
		// missing/invalid bounds fall back to the default.
		const executionLimits = {
			machineType: provenance.executionLimits.machineType,
			ttlSeconds:
				existing?.provider === "boat" &&
				existing.sourceKind === "boat-setup" &&
				existingLimits?.machineType ===
					provenance.executionLimits.machineType &&
				isNativeBoatPolicyTtl(existingLimits.ttlSeconds)
					? existingLimits.ttlSeconds
					: provenance.executionLimits.ttlSeconds,
		};
		if (
			existing &&
			!existing.disabledAt &&
			existing.provider === "boat" &&
			existing.sourceKind === "boat-setup" &&
			existing.image === null &&
			existing.capabilityProfile === "isolated" &&
			existing.templateName === provenance.templateName &&
			existing.templateSnapshotId === provenance.templateSnapshotId &&
			existing.provenance?.recipeHash === provenance.recipeHash &&
			existing.provenance?.operationId === row.id &&
			existingLimits?.machineType === executionLimits.machineType &&
			existingLimits?.ttlSeconds === executionLimits.ttlSeconds
		) {
			return existing;
		}
		const table = tables.sandboxProjectPolicy;
		const values = {
			provider: "boat",
			sourceKind: "boat-setup",
			image: null,
			templateName: provenance.templateName,
			templateSnapshotId: provenance.templateSnapshotId,
			provenance: preserveResourceOwnerGrantProvenance(
				{ ...provenance, executionLimits },
				existing?.provenance,
			),
			capabilityProfile: "isolated",
			disabledAt: null,
			updatedAt: new Date(),
		};
		const [saved] = existing
			? await tx
					.update(table)
					.set({ ...values, revision: existing.revision + 1 })
					.where(sql`${table.projectId} = ${row.projectId}`)
					.returning()
			: await tx
					.insert(table)
					.values({
						...values,
						projectId: row.projectId,
						organizationId: row.organizationId,
					})
					.returning();
		if (!saved) {
			throw new HTTPException(409, {
				message: "Native recipe policy activation conflicted",
			});
		}
		return saved;
	});
}
function primaryFailureView(
	row: Operation,
): NonNullable<BoatRecipeState["primaryFailure"]> | null {
	const value = row.state.primaryFailure;
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return null;
	}
	const failure = value as Record<string, unknown>;
	const { operationId, sourceDigest, observedAt, providerState, exitCode } =
		failure;
	if (
		failure.version !== 1 ||
		failure.code !== "boat_recipe_setup_failed" ||
		operationId !== row.id ||
		sourceDigest !== row.sourceDigest ||
		row.recipe.operationId !== row.id ||
		row.recipe.sourceDigest !== row.sourceDigest ||
		failure.phase !== "setup" ||
		failure.setupStatus !== "failed" ||
		typeof observedAt !== "string" ||
		observedAt.length !== 24 ||
		!Number.isFinite(Date.parse(observedAt)) ||
		new Date(observedAt).toISOString() !== observedAt ||
		(providerState !== "ready" &&
			providerState !== "running" &&
			providerState !== "idle") ||
		exitCode !== null
	) {
		return null;
	}
	return {
		version: 1,
		code: "boat_recipe_setup_failed",
		operationId,
		sourceDigest,
		phase: "setup",
		observedAt,
		providerState,
		setupStatus: "failed",
		exitCode,
		guestReported: projectGuestSetupDiagnostic(
			row.recipe as unknown as BoatSetupRecipe,
			failure.guestReported,
		),
	};
}

import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import {
	BackupStatus,
	db,
	getStorageMode,
	getTursoPitrOldestTimestamp,
	OrganizationPlan,
	RestoreStatus,
	StorageMode,
	tables,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";

import type { ServerTypes } from "@/vars.js";

const backupRoutes = new OpenAPIHono<ServerTypes>();
const STORAGE_MODE = getStorageMode();

async function getOldestRestorePointForCurrentStorageMode(): Promise<
	string | null
> {
	if (STORAGE_MODE !== StorageMode.TURSO_CLOUD) {
		return null;
	}

	try {
		return (await getTursoPitrOldestTimestamp())?.toISOString() ?? null;
	} catch (error) {
		logger.warn("Failed to determine Turso PITR retention window", {
			error: error instanceof Error ? error.message : String(error),
		});
		return null;
	}
}

async function verifyOrgAccess(
	userId: string,
	orgId: string,
): Promise<{ organizationId: string; plan: string }> {
	const userOrg = await db.query.userOrganization.findFirst({
		where: {
			userId,
			organizationId: orgId,
		},
		with: {
			organization: true,
		},
	});

	if (!userOrg?.organization) {
		throw new HTTPException(404, { message: "Organization not found" });
	}

	return {
		organizationId: userOrg.organization.id,
		plan: userOrg.organization.plan,
	};
}

async function verifyDatabaseAccess(
	userId: string,
	orgId: string,
	databaseId: string,
): Promise<{ databaseId: string; organizationId: string; plan: string }> {
	const { organizationId, plan } = await verifyOrgAccess(userId, orgId);

	const database = await db.query.database.findFirst({
		where: {
			id: databaseId,
			organizationId,
		},
	});

	if (!database) {
		throw new HTTPException(404, { message: "Database not found" });
	}

	return { databaseId: database.id, organizationId, plan };
}

const getBackupStatusRoute = createRoute({
	method: "get",
	path: "/{orgId}/backup/status",
	request: {
		params: z.object({ orgId: z.string() }),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						enabled: z.boolean(),
						storageMode: z.enum(["basic", "turso-cloud"]),
						status: z.enum([
							"active",
							"inactive",
							"starting",
							"stopping",
							"error",
						]),
						lastHeartbeat: z.string().nullable(),
						lastError: z.string().nullable(),
						databaseCount: z.number(),
						oldestRestorePoint: z.string().nullable(),
					}),
				},
			},
			description: "Backup status for organization",
		},
	},
});

backupRoutes.openapi(getBackupStatusRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { orgId } = c.req.param();
	const { plan } = await verifyOrgAccess(user.id, orgId);

	const isPro = plan === OrganizationPlan.PRO;

	const backup = await db.query.organizationBackup.findFirst({
		where: { organizationId: orgId },
	});

	const databases = await db.query.database.findMany({
		where: { organizationId: orgId },
		columns: { id: true },
	});
	const oldestRestorePoint = await getOldestRestorePointForCurrentStorageMode();

	return c.json({
		enabled: isPro,
		storageMode: STORAGE_MODE,
		status: backup?.status ?? BackupStatus.INACTIVE,
		lastHeartbeat: backup?.lastHeartbeat?.toISOString() ?? null,
		lastError: backup?.lastError ?? null,
		databaseCount: databases.length,
		oldestRestorePoint,
	});
});

const listSnapshotsRoute = createRoute({
	method: "get",
	path: "/{orgId}/databases/{databaseId}/snapshots",
	request: {
		params: z.object({ orgId: z.string(), databaseId: z.string() }),
		query: z.object({
			limit: z.string().optional(),
			offset: z.string().optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						snapshots: z.array(
							z.object({
								id: z.string(),
								createdAt: z.string(),
								generation: z.string(),
								walIndex: z.number(),
								sizeBytes: z.number().nullable(),
							}),
						),
						total: z.number(),
						oldestRestorePoint: z.string().nullable(),
					}),
				},
			},
			description: "List of backup snapshots",
		},
	},
});

backupRoutes.openapi(listSnapshotsRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { orgId, databaseId } = c.req.param();
	const { limit: limitStr, offset: offsetStr } = c.req.valid("query");

	const limit = Math.min(parseInt(limitStr ?? "20", 10), 100);
	const offset = parseInt(offsetStr ?? "0", 10);

	await verifyDatabaseAccess(user.id, orgId, databaseId);

	if (STORAGE_MODE === StorageMode.TURSO_CLOUD) {
		return c.json({
			snapshots: [],
			total: 0,
			oldestRestorePoint: await getOldestRestorePointForCurrentStorageMode(),
		});
	}

	const snapshots = await db.query.databaseBackupSnapshot.findMany({
		where: { databaseId },
		orderBy: (s, { desc }) => [desc(s.createdAt)],
		limit,
		offset,
	});

	const countResult = await db.query.databaseBackupSnapshot.findMany({
		where: { databaseId },
		columns: { id: true },
	});

	return c.json({
		snapshots: snapshots.map((s) => ({
			id: s.id,
			createdAt: s.createdAt.toISOString(),
			generation: s.generation,
			walIndex: s.walIndex,
			sizeBytes: s.sizeBytes,
		})),
		total: countResult.length,
		oldestRestorePoint: null,
	});
});

const restoreStatusValues = [
	"pending",
	"in_progress",
	"completed",
	"failed",
] as const;

const requestRestoreRoute = createRoute({
	method: "post",
	path: "/{orgId}/databases/{databaseId}/restore",
	request: {
		params: z.object({ orgId: z.string(), databaseId: z.string() }),
		body: {
			content: {
				"application/json": {
					schema: z.object({
						snapshotId: z.string().optional(),
						targetTimestamp: z.string().optional(),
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
						restoreId: z.string(),
						status: z.enum(restoreStatusValues),
					}),
				},
			},
			description: "Restore request created",
		},
	},
});

backupRoutes.openapi(requestRestoreRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { orgId, databaseId } = c.req.param();
	const { snapshotId, targetTimestamp } = c.req.valid("json");

	const { plan } = await verifyDatabaseAccess(user.id, orgId, databaseId);

	if (plan !== OrganizationPlan.PRO) {
		throw new HTTPException(403, { message: "Pro plan required for restore" });
	}

	const pendingRestore = await db.query.databaseRestore.findFirst({
		where: {
			databaseId,
			status: { in: [RestoreStatus.PENDING, RestoreStatus.IN_PROGRESS] },
		},
	});

	if (pendingRestore) {
		throw new HTTPException(409, {
			message: "A restore is already in progress for this database",
		});
	}

	const [restore] = await db
		.insert(tables.databaseRestore)
		.values({
			databaseId,
			snapshotId: snapshotId ?? null,
			targetTimestamp: targetTimestamp ? new Date(targetTimestamp) : null,
			requestedByUserId: user.id,
			status: RestoreStatus.PENDING,
		})
		.returning();

	logger.info("Restore request created", {
		restoreId: restore.id,
		databaseId,
		organizationId: orgId,
	});

	return c.json({
		restoreId: restore.id,
		status: restore.status,
	});
});

const getRestoreStatusRoute = createRoute({
	method: "get",
	path: "/{orgId}/databases/{databaseId}/restore/{restoreId}",
	request: {
		params: z.object({
			orgId: z.string(),
			databaseId: z.string(),
			restoreId: z.string(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						id: z.string(),
						status: z.enum(restoreStatusValues),
						createdAt: z.string(),
						completedAt: z.string().nullable(),
						errorMessage: z.string().nullable(),
					}),
				},
			},
			description: "Restore status",
		},
	},
});

backupRoutes.openapi(getRestoreStatusRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { orgId, databaseId, restoreId } = c.req.param();

	await verifyDatabaseAccess(user.id, orgId, databaseId);

	const restore = await db.query.databaseRestore.findFirst({
		where: { id: restoreId, databaseId },
	});

	if (!restore) {
		throw new HTTPException(404, { message: "Restore not found" });
	}

	return c.json({
		id: restore.id,
		status: restore.status,
		createdAt: restore.createdAt.toISOString(),
		completedAt: restore.completedAt?.toISOString() ?? null,
		errorMessage: restore.errorMessage,
	});
});

const listRestoresRoute = createRoute({
	method: "get",
	path: "/{orgId}/databases/{databaseId}/restores",
	request: {
		params: z.object({ orgId: z.string(), databaseId: z.string() }),
		query: z.object({
			limit: z.string().optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						restores: z.array(
							z.object({
								id: z.string(),
								status: z.enum(restoreStatusValues),
								createdAt: z.string(),
								completedAt: z.string().nullable(),
								errorMessage: z.string().nullable(),
							}),
						),
					}),
				},
			},
			description: "List of restore operations",
		},
	},
});

backupRoutes.openapi(listRestoresRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { orgId, databaseId } = c.req.param();
	const { limit: limitStr } = c.req.valid("query");

	const limit = Math.min(parseInt(limitStr ?? "10", 10), 50);

	await verifyDatabaseAccess(user.id, orgId, databaseId);

	const restores = await db.query.databaseRestore.findMany({
		where: { databaseId },
		orderBy: (r, { desc }) => [desc(r.createdAt)],
		limit,
	});

	return c.json({
		restores: restores.map((r) => ({
			id: r.id,
			status: r.status,
			createdAt: r.createdAt.toISOString(),
			completedAt: r.completedAt?.toISOString() ?? null,
			errorMessage: r.errorMessage,
		})),
	});
});

export default backupRoutes;

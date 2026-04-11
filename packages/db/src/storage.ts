import { sql } from "drizzle-orm";

import { db } from "./db.js";
import {
	databasePlacement,
	StorageBackend,
	storageGroup,
	storageGroupReplica,
	StorageGroupReplicaRole,
} from "./schema.js";
import {
	StorageMode,
	getStorageMode,
	isTursoCloudStorageMode,
} from "./storage-mode.js";
import {
	deleteTursoDatabase,
	ensureTursoDatabase,
	ensureTursoGroup,
	getTursoDatabaseHttpUrl,
	getTursoDatabaseName,
	getTursoGroupAuthToken,
	getTursoGroupName,
	tursoDatabaseExists,
} from "./turso.js";

const DEFAULT_STORAGE_GROUP_REGION = "us-central1";

async function clearStorageGroupReplicas(
	storageGroupId: string,
): Promise<void> {
	await db
		.delete(storageGroupReplica)
		.where(sql`${storageGroupReplica.storageGroupId} = ${storageGroupId}`);
}

export async function getDatabasePlacement(databaseId: string) {
	return await db.query.databasePlacement.findFirst({
		where: {
			databaseId,
		},
		with: {
			database: true,
			storageGroup: {
				with: {
					replicas: true,
				},
			},
		},
	});
}

export async function ensureDefaultTursoStorageGroup() {
	await ensureTursoGroup();

	let group = await db.query.storageGroup.findFirst({
		where: {
			name: getTursoGroupName(),
			backend: StorageBackend.LIBSQL,
		},
		with: {
			replicas: true,
		},
	});

	if (group) {
		if (group.replicas.length > 0) {
			await clearStorageGroupReplicas(group.id);
		}
		return (
			(await db.query.storageGroup.findFirst({
				where: {
					name: getTursoGroupName(),
					backend: StorageBackend.LIBSQL,
				},
				with: {
					replicas: true,
				},
			})) ?? group
		);
	}

	await db
		.insert(storageGroup)
		.values({
			name: getTursoGroupName(),
			backend: StorageBackend.LIBSQL,
			region: DEFAULT_STORAGE_GROUP_REGION,
		})
		.onConflictDoNothing();

	group = await db.query.storageGroup.findFirst({
		where: {
			name: getTursoGroupName(),
			backend: StorageBackend.LIBSQL,
		},
		with: {
			replicas: true,
		},
	});

	if (!group) {
		throw new Error("Failed to create default Turso storage group");
	}

	return group;
}

export async function ensureDatabasePlacement(options: {
	databaseId: string;
	namespace?: string;
	storageGroupId?: string;
}) {
	if (getStorageMode() === StorageMode.BASIC) {
		return null;
	}

	let placement = await getDatabasePlacement(options.databaseId);

	if (placement && isTursoCloudStorageMode()) {
		await ensureTursoDatabase({ name: placement.namespace });
		return placement;
	}

	if (!placement) {
		const groupId =
			options.storageGroupId ?? (await ensureDefaultTursoStorageGroup()).id;
		const namespace =
			options.namespace ?? getTursoDatabaseName(options.databaseId);
		const databaseAlreadyExists = await tursoDatabaseExists(namespace);
		await ensureTursoDatabase({ name: namespace });

		try {
			await db
				.insert(databasePlacement)
				.values({
					databaseId: options.databaseId,
					storageGroupId: groupId,
					namespace,
				})
				.onConflictDoNothing();
		} catch (error) {
			if (!databaseAlreadyExists) {
				await deleteTursoDatabase(namespace).catch(() => undefined);
			}
			throw error;
		}

		placement = await getDatabasePlacement(options.databaseId);
	}

	if (!placement) {
		throw new Error(
			`Failed to create placement for database ${options.databaseId}`,
		);
	}

	return placement;
}

export async function getDatabasePlacementWithPrimary(databaseId: string) {
	if (getStorageMode() === StorageMode.BASIC) {
		return null;
	}

	const placement = await getDatabasePlacement(databaseId);
	if (!placement) {
		return null;
	}

	if (isTursoCloudStorageMode()) {
		return {
			...placement,
			primaryReplica: {
				role: StorageGroupReplicaRole.PRIMARY,
				httpUrl: getTursoDatabaseHttpUrl(placement.namespace),
				adminUrl: undefined,
				authToken: getTursoGroupAuthToken(),
			},
			replicas: [] as Array<{
				httpUrl?: string;
				adminUrl?: string;
				authToken?: string;
			}>,
		};
	}

	return null;
}

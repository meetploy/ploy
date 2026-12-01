import { db } from "./db.js";
import { databasePlacement, StorageBackend, storageGroup } from "./schema.js";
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
	getTursoPrimaryLocation,
	tursoDatabaseExists,
} from "./turso.js";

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
		return group;
	}

	await db
		.insert(storageGroup)
		.values({
			name: getTursoGroupName(),
			backend: StorageBackend.LIBSQL,
			region: getTursoPrimaryLocation(),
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

/** The database is being deleted; its storage must not be (re)created. */
export class DatabaseDeletingError extends Error {
	public constructor(databaseId: string) {
		super(`Database ${databaseId} is being deleted`);
		this.name = "DatabaseDeletingError";
	}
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
	if (placement?.database?.deletingAt) {
		throw new DatabaseDeletingError(options.databaseId);
	}

	if (placement && isTursoCloudStorageMode()) {
		await ensureTursoDatabase({ name: placement.namespace });
		return placement;
	}

	if (!placement) {
		const groupId =
			options.storageGroupId ?? (await ensureDefaultTursoStorageGroup()).id;
		const databaseRow = await db.query.database.findFirst({
			where: { id: options.databaseId },
			columns: { tursoCloudId: true, deletingAt: true },
		});
		if (!databaseRow) {
			throw new Error(
				`Database ${options.databaseId} not found when creating placement`,
			);
		}
		if (databaseRow.deletingAt) {
			throw new DatabaseDeletingError(options.databaseId);
		}
		const namespace =
			options.namespace ?? getTursoDatabaseName(databaseRow.tursoCloudId);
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
			url: getTursoDatabaseHttpUrl(placement.namespace),
			authToken: getTursoGroupAuthToken(),
		};
	}

	return null;
}

/**
 * Drops the Turso database backing a Ploy database. Safe to repeat: a missing
 * Turso database counts as deleted. Returns the dropped namespace, or null when
 * the database row and its placement are both gone.
 */
export async function deleteTursoDatabaseStorage(
	databaseId: string,
): Promise<string | null> {
	const placement = await db.query.databasePlacement.findFirst({
		where: { databaseId },
		columns: { namespace: true },
	});
	let namespace = placement?.namespace;
	if (!namespace) {
		// A placement insert can fail after the Turso database was created, so
		// fall back to the name ensureDatabasePlacement would have used.
		const databaseRow = await db.query.database.findFirst({
			where: { id: databaseId },
			columns: { tursoCloudId: true },
		});
		if (!databaseRow) {
			return null;
		}
		namespace = getTursoDatabaseName(databaseRow.tursoCloudId);
	}

	await deleteTursoDatabase(namespace);
	return namespace;
}

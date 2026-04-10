import { db } from "./db.js";
import { ensureLibsqlNamespace } from "./libsql-admin.js";
import {
	databasePlacement,
	StorageBackend,
	storageGroup,
	storageGroupReplica,
	StorageGroupReplicaRole,
} from "./schema.js";

const DEFAULT_LIBSQL_STORAGE_GROUP_NAME =
	process.env.LIBSQL_DEFAULT_STORAGE_GROUP_NAME ?? "libsql-default";
const DEFAULT_LIBSQL_STORAGE_GROUP_REGION =
	process.env.LIBSQL_DEFAULT_STORAGE_GROUP_REGION ?? "us-central1";
const USE_LOCAL_LIBSQL_DEFAULTS = process.env.NODE_ENV !== "production";

function getLibsqlDefault(
	environmentValue: string | undefined,
	localDefault: string,
): string | undefined {
	return (
		environmentValue ?? (USE_LOCAL_LIBSQL_DEFAULTS ? localDefault : undefined)
	);
}

const DEFAULT_LIBSQL_PRIMARY_HTTP_URL = getLibsqlDefault(
	process.env.LIBSQL_PRIMARY_HTTP_URL,
	"http://127.0.0.1:18180",
);
const DEFAULT_LIBSQL_PRIMARY_ADMIN_URL = getLibsqlDefault(
	process.env.LIBSQL_PRIMARY_ADMIN_URL,
	"http://127.0.0.1:18182",
);
const DEFAULT_LIBSQL_PRIMARY_GRPC_URL = getLibsqlDefault(
	process.env.LIBSQL_PRIMARY_GRPC_URL,
	"http://127.0.0.1:15101",
);
const DEFAULT_LIBSQL_REPLICA_HTTP_URL = getLibsqlDefault(
	process.env.LIBSQL_REPLICA_HTTP_URL,
	"http://127.0.0.1:28180",
);
const DEFAULT_LIBSQL_REPLICA_ADMIN_URL = getLibsqlDefault(
	process.env.LIBSQL_REPLICA_ADMIN_URL,
	"http://127.0.0.1:28182",
);
const DEFAULT_LIBSQL_REPLICA_GRPC_URL = process.env.LIBSQL_REPLICA_GRPC_URL;

function getConfiguredReplicaDefinitions(): Array<{
	role: StorageGroupReplicaRole;
	httpUrl?: string;
	adminUrl?: string;
	grpcUrl?: string;
}> | null {
	if (
		DEFAULT_LIBSQL_PRIMARY_HTTP_URL === undefined ||
		DEFAULT_LIBSQL_PRIMARY_ADMIN_URL === undefined
	) {
		return null;
	}

	const replicas: Array<{
		role: StorageGroupReplicaRole;
		httpUrl?: string;
		adminUrl?: string;
		grpcUrl?: string;
	}> = [
		{
			role: StorageGroupReplicaRole.PRIMARY,
			httpUrl: DEFAULT_LIBSQL_PRIMARY_HTTP_URL,
			adminUrl: DEFAULT_LIBSQL_PRIMARY_ADMIN_URL,
			grpcUrl: DEFAULT_LIBSQL_PRIMARY_GRPC_URL,
		},
	];

	if (
		DEFAULT_LIBSQL_REPLICA_HTTP_URL !== undefined ||
		DEFAULT_LIBSQL_REPLICA_ADMIN_URL !== undefined ||
		DEFAULT_LIBSQL_REPLICA_GRPC_URL !== undefined
	) {
		replicas.push({
			role: StorageGroupReplicaRole.REPLICA,
			httpUrl: DEFAULT_LIBSQL_REPLICA_HTTP_URL,
			adminUrl: DEFAULT_LIBSQL_REPLICA_ADMIN_URL,
			grpcUrl: DEFAULT_LIBSQL_REPLICA_GRPC_URL,
		});
	}

	return replicas;
}

async function ensureDefaultLibsqlReplicas(
	storageGroupId: string,
): Promise<void> {
	const replicas = getConfiguredReplicaDefinitions();
	if (replicas === null) {
		return;
	}

	for (const replica of replicas) {
		await db
			.insert(storageGroupReplica)
			.values({
				storageGroupId,
				role: replica.role,
				httpUrl: replica.httpUrl,
				adminUrl: replica.adminUrl,
				grpcUrl: replica.grpcUrl,
			})
			.onConflictDoUpdate({
				target: [storageGroupReplica.storageGroupId, storageGroupReplica.role],
				set: {
					httpUrl: replica.httpUrl,
					adminUrl: replica.adminUrl,
					grpcUrl: replica.grpcUrl,
					updatedAt: new Date(),
				},
			});
	}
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

export async function ensureDefaultLibsqlStorageGroup() {
	let group = await db.query.storageGroup.findFirst({
		where: {
			name: DEFAULT_LIBSQL_STORAGE_GROUP_NAME,
			backend: StorageBackend.LIBSQL,
		},
		with: {
			replicas: true,
		},
	});

	if (group) {
		await ensureDefaultLibsqlReplicas(group.id);
		return (
			(await db.query.storageGroup.findFirst({
				where: {
					name: DEFAULT_LIBSQL_STORAGE_GROUP_NAME,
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
			name: DEFAULT_LIBSQL_STORAGE_GROUP_NAME,
			backend: StorageBackend.LIBSQL,
			region: DEFAULT_LIBSQL_STORAGE_GROUP_REGION,
		})
		.onConflictDoNothing();

	group = await db.query.storageGroup.findFirst({
		where: {
			name: DEFAULT_LIBSQL_STORAGE_GROUP_NAME,
			backend: StorageBackend.LIBSQL,
		},
		with: {
			replicas: true,
		},
	});

	if (!group) {
		throw new Error("Failed to create default libSQL storage group");
	}

	await ensureDefaultLibsqlReplicas(group.id);

	group = await db.query.storageGroup.findFirst({
		where: {
			name: DEFAULT_LIBSQL_STORAGE_GROUP_NAME,
			backend: StorageBackend.LIBSQL,
		},
		with: {
			replicas: true,
		},
	});

	if (!group) {
		throw new Error("Failed to load default libSQL storage group");
	}

	return group;
}

export async function ensureDatabasePlacement(options: {
	databaseId: string;
	namespace?: string;
	storageGroupId?: string;
}) {
	let placement = await getDatabasePlacement(options.databaseId);

	if (!placement) {
		const groupId =
			options.storageGroupId ?? (await ensureDefaultLibsqlStorageGroup()).id;

		await db
			.insert(databasePlacement)
			.values({
				databaseId: options.databaseId,
				storageGroupId: groupId,
				namespace: options.namespace ?? options.databaseId,
			})
			.onConflictDoNothing();

		placement = await getDatabasePlacement(options.databaseId);
	}

	if (!placement) {
		throw new Error(
			`Failed to create placement for database ${options.databaseId}`,
		);
	}

	const primaryReplica =
		placement.storageGroup?.replicas.find(
			(replica) => replica.role === StorageGroupReplicaRole.PRIMARY,
		) ?? null;

	if (!primaryReplica?.adminUrl) {
		return placement;
	}

	await ensureLibsqlNamespace({
		adminUrl: primaryReplica.adminUrl,
		namespace: placement.namespace,
	});

	return placement;
}

export async function getDatabasePlacementWithPrimary(databaseId: string) {
	const placement = await getDatabasePlacement(databaseId);
	if (!placement) {
		return null;
	}

	const primaryReplica =
		placement.storageGroup?.replicas.find(
			(replica) => replica.role === StorageGroupReplicaRole.PRIMARY,
		) ?? null;

	return {
		...placement,
		primaryReplica,
	};
}

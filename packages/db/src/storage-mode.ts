export const StorageMode = {
	BASIC: "basic",
	TURSO_CLOUD: "turso-cloud",
} as const;

export type StorageMode = (typeof StorageMode)[keyof typeof StorageMode];

export function getStorageMode(
	env: NodeJS.ProcessEnv = process.env,
): StorageMode {
	const rawMode = env.DB_STORAGE_MODE?.trim().toLowerCase();

	if (!rawMode || rawMode === StorageMode.BASIC) {
		return StorageMode.BASIC;
	}

	if (rawMode === StorageMode.TURSO_CLOUD) {
		return StorageMode.TURSO_CLOUD;
	}

	throw new Error(
		`Unsupported DB_STORAGE_MODE: ${rawMode}. Expected "${StorageMode.BASIC}" or "${StorageMode.TURSO_CLOUD}".`,
	);
}

export function isTursoCloudStorageMode(
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	return getStorageMode(env) === StorageMode.TURSO_CLOUD;
}

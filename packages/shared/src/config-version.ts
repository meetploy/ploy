/** Runtime variable holding the versions of the values loaded beside it. */
export const CONFIG_VERSIONS_VARIABLE = "PLOY_CONFIG_VERSIONS";

/**
 * Columns to store with every write of an environment variable. The version is
 * random, so it says nothing about the value, and repeats `updatedAt`: a
 * writer that does not know versions moves only `updatedAt`, which voids the
 * version instead of leaving it on a value it was not issued for.
 */
export function newConfigVersion(): { version: string; updatedAt: Date } {
	const updatedAt = new Date();
	return {
		version: `${updatedAt.getTime()}.${crypto.randomUUID()}`,
		updatedAt,
	};
}

/** The version of a stored value, or null when none was issued for it. */
export function validConfigVersion(row: {
	version?: string | null;
	updatedAt?: Date;
}): string | null {
	return row.version &&
		row.updatedAt &&
		row.version.startsWith(`${row.updatedAt.getTime()}.`)
		? row.version
		: null;
}

/**
 * Versions by variable name. A name without a valid version, or stored more
 * than once, is left out: which value it stands for is unknown.
 */
export function configVersions(
	rows: { key: string; version?: string | null; updatedAt?: Date }[],
): Record<string, string> {
	const stored = new Map<string, number>();
	for (const { key } of rows) {
		stored.set(key, (stored.get(key) ?? 0) + 1);
	}
	return Object.fromEntries(
		rows.flatMap((row) => {
			const version = validConfigVersion(row);
			return version && stored.get(row.key) === 1 ? [[row.key, version]] : [];
		}),
	);
}

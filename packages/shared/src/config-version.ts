/** Runtime variable reporting what the running worker was loaded with. */
export const CONFIG_VERSIONS_VARIABLE = "PLOY_CONFIG_VERSIONS";

/** Set by Ploy on every deployment, over a stored variable of the same name. */
const RESERVED_VARIABLES = new Set([
	"PLOY_URL",
	"PLOY_SHA_URL",
	"PLOY_BRANCH_URL",
	"PLOY_LIVE_URL",
	"PLOY_BRANCH",
	"PLOY_COMMIT",
	"PLOY_DEPLOYMENT_ID",
	"PLOY_SKEW_PROTECTION",
	CONFIG_VERSIONS_VARIABLE,
]);

/** Whether a project may not store a variable of this name. */
export function isReservedVariable(key: string): boolean {
	return RESERVED_VARIABLES.has(key);
}

interface VersionedVariable {
	key: string;
	version?: string | null;
}

/**
 * The version of a stored variable, or null when it proves nothing: the value
 * was stored before versions existed, or Ploy may replace it at runtime. That
 * covers every `PLOY_` name, since some are set only with certain features.
 */
export function configVersion({
	key,
	version,
}: VersionedVariable): string | null {
	return key.startsWith("PLOY_") ? null : (version ?? null);
}

/**
 * The value of `PLOY_CONFIG_VERSIONS`. It speaks for one worker only, which it
 * says itself, and names its deployment, so that a copy from elsewhere does not
 * match. Left out are variables without a version, names stored more than once,
 * and values the worker does not get exactly as stored.
 */
export function describeLoadedConfig({
	stored,
	loaded,
	...scope
}: {
	projectId: string;
	deploymentId: string;
	stored: (VersionedVariable & { value: string })[];
	loaded: Record<string, string>;
}): string {
	const count = new Map<string, number>();
	for (const { key } of stored) {
		count.set(key, (count.get(key) ?? 0) + 1);
	}
	const versions = Object.fromEntries(
		stored.flatMap((variable) => {
			const version = configVersion(variable);
			return version &&
				count.get(variable.key) === 1 &&
				loaded[variable.key] === variable.value
				? [[variable.key, version]]
				: [];
		}),
	);
	return JSON.stringify({ coverage: "this-worker", ...scope, versions });
}

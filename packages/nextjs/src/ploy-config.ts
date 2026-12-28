/** A resource by name, alone or with its options. */
type ResourceValue = string | { name: string };

/** The part of ploy.yaml that local development with `next dev` reads. */
export interface PloyConfig {
	base?: string;
	migrations?: string;
	db?: Record<string, ResourceValue>;
	state?: Record<string, ResourceValue>;
	cache?: Record<string, ResourceValue>;
	queue?: Record<string, ResourceValue>;
	workflow?: Record<string, ResourceValue>;
	fs?: Record<string, ResourceValue>;
	cron?: Record<string, string>;
	auth?: { binding: string };
	email?: { binding?: string; receive?: string[] };
}

/** Resource names by binding name, for one of the binding maps. */
export function resourceNames(
	bindings: Record<string, ResourceValue | null> | undefined,
): Record<string, string> {
	return Object.fromEntries(
		Object.entries(bindings ?? {}).flatMap(([binding, value]) => {
			const name = typeof value === "object" ? value?.name : value;
			return name ? [[binding, String(name)]] : [];
		}),
	);
}

export const ASSET_INDEX_OBJECT_NAME = "ploy-assets.json";

// Larger sites skip the index and keep probing storage per request, so one
// deployment cannot pin an unbounded set of paths in handler memory.
export const MAX_ASSET_INDEX_PATHS = 50_000;

export interface AssetIndex {
	version: 1;
	paths: string[];
}

export function parseAssetIndex(content: string): Set<string> | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(content);
	} catch {
		return null;
	}

	if (
		typeof parsed !== "object" ||
		parsed === null ||
		!("version" in parsed) ||
		parsed.version !== 1 ||
		!("paths" in parsed) ||
		!Array.isArray(parsed.paths)
	) {
		return null;
	}

	const paths = new Set<string>();
	for (const path of parsed.paths) {
		if (typeof path !== "string" || !path.startsWith("/")) {
			return null;
		}
		paths.add(path);
	}

	return paths;
}

import { formatError } from "@/error.js";

import {
	ASSET_INDEX_OBJECT_NAME,
	ExpiringMemoryCache,
	parseAssetIndex,
} from "@meetploy/shared";

import type { BuildManifest } from "@/load.js";
import type { S3mini } from "@steebchen/s3mini";

export type AssetReadMode = "dynamic" | "legacy-static" | "static";

const ASSET_INDEX_TTL_MS = 6 * 60 * 60 * 1000;
const MISSING_ASSET_INDEX_TTL_MS = 30_000;
const FAILED_ASSET_INDEX_TTL_MS = 5_000;
const MAX_CACHED_ASSET_INDEXES = 1_000;
const MAX_CACHED_ASSET_INDEX_BYTES = 32 * 1024 * 1024;
// Rough per-path cost of a Set entry on top of the string itself.
const ASSET_INDEX_ENTRY_OVERHEAD_BYTES = 64;

interface CachedAssetIndex {
	paths: ReadonlySet<string> | null;
	failed?: boolean;
}

// Isolate-local so a lookup is a Set probe rather than a deserialization of
// every indexed path. Loads are not shared across requests: a promise driven by
// one request's I/O is canceled when that request ends.
const assetIndexCache = new ExpiringMemoryCache<CachedAssetIndex>(
	MAX_CACHED_ASSET_INDEXES,
	MAX_CACHED_ASSET_INDEX_BYTES,
);

/**
 * Returns the deployment's asset paths, or null when the deployment predates
 * the index or it cannot be read, in which case callers probe storage.
 */
export async function getAssetIndex(
	s3Client: Pick<S3mini, "getObject">,
	fsDir: string,
	manifest: BuildManifest,
	onFailure: "probe" | "throw" = "probe",
	mode: AssetReadMode = "dynamic",
): Promise<ReadonlySet<string> | null> {
	if (manifest.assets?.index !== ASSET_INDEX_OBJECT_NAME) {
		return null;
	}

	const objectKey = `${fsDir}${ASSET_INDEX_OBJECT_NAME}`;
	const key = `${mode}:${objectKey}`;
	const cached = assetIndexCache.get(key);
	// Ordinary reads can probe individual objects during an outage. A skew
	// lookup needs both indexes, so it must retry rather than reuse that failure.
	if (cached && !(cached.failed && onFailure === "throw")) {
		return cached.paths;
	}

	let content: string | null;
	try {
		content = await s3Client.getObject(objectKey);
	} catch (error) {
		if (onFailure === "throw") {
			throw error;
		}
		// eslint-disable-next-line no-console
		console.error("[handler] asset index load error:", formatError(error));
		assetIndexCache.set(
			key,
			{ paths: null, failed: true },
			FAILED_ASSET_INDEX_TTL_MS,
		);
		return null;
	}

	const paths = content ? parseAssetIndex(content) : null;
	if (content && paths) {
		assetIndexCache.set(
			key,
			{ paths },
			ASSET_INDEX_TTL_MS,
			content.length + paths.size * ASSET_INDEX_ENTRY_OVERHEAD_BYTES,
		);
	} else {
		// eslint-disable-next-line no-console
		console.warn(`[handler] asset index missing or invalid at ${key}`);
		assetIndexCache.set(key, { paths: null }, MISSING_ASSET_INDEX_TTL_MS);
	}

	return paths;
}

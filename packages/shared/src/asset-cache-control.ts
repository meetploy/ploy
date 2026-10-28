export const IMMUTABLE_ASSET_CACHE_CONTROL =
	"public, max-age=31536000, immutable";
export const REVALIDATE_ASSET_CACHE_CONTROL =
	"public, max-age=0, must-revalidate";

// Vite/Rollup's default `assets/[name]-[hash][extname]`: an 8-character
// base64url hash. Requiring a digit or capital keeps names such as
// `logo-darkmode.svg` out; an all-lowercase hash only loses the long TTL.
const VITE_HASHED_ASSET_PATH =
	/^\/assets\/(?:[^/]+\/)*[^/]+-(?=[\w-]{0,7}[A-Z0-9])[\w-]{8}(?:\.[A-Za-z0-9]+)+$/;

/**
 * Whether a served asset path is content-hashed by its framework, so its bytes
 * never change under the same URL.
 */
export function isImmutableAssetPath(path: string): boolean {
	if (path.startsWith("/_next/static/")) {
		return true;
	}
	// Nuxt's build metadata (`/_nuxt/builds/latest.json`) changes per deploy.
	if (path.startsWith("/_nuxt/")) {
		return !path.startsWith("/_nuxt/builds/");
	}
	return VITE_HASHED_ASSET_PATH.test(path);
}

export function getAssetCacheControl(path: string): string {
	return isImmutableAssetPath(path)
		? IMMUTABLE_ASSET_CACHE_CONTROL
		: REVALIDATE_ASSET_CACHE_CONTROL;
}

export const IMMUTABLE_ASSET_CACHE_CONTROL =
	"public, max-age=31536000, immutable";
export const REVALIDATE_ASSET_CACHE_CONTROL =
	"public, max-age=0, must-revalidate";
// Unhashed media keeps its URL across deploys, so a replaced file can be served
// stale for up to an hour in browsers and four at the edge.
export const MEDIA_ASSET_CACHE_CONTROL = "public, max-age=3600, s-maxage=14400";

// Images, fonts, audio, video and documents: rarely replaced under the same
// name, and not tied to a deployment's hashed build output.
const MEDIA_ASSET_EXTENSIONS = new Set([
	"avif",
	"bmp",
	"gif",
	"ico",
	"jpeg",
	"jpg",
	"png",
	"svg",
	"webp",
	"eot",
	"otf",
	"ttf",
	"woff",
	"woff2",
	"mp3",
	"mp4",
	"ogg",
	"wav",
	"webm",
	"pdf",
]);

// Vite/Rollup's default `assets/[name]-[hash][extname]`: an 8-character
// base64url hash. Requiring a digit or capital keeps names such as
// `logo-darkmode.svg` out; an all-lowercase hash only loses the long TTL.
const VITE_HASHED_ASSET_PATH =
	/^\/assets\/(?:[^/]+\/)*[^/]+-(?=[\w-]{0,7}[A-Z0-9])[\w-]{8}(?:\.[A-Za-z0-9]+)+$/;

// Astro uses a dot before the Rollup hash, with an optional image transform suffix.
const ASTRO_HASHED_ASSET_PATH =
	/^\/_astro\/(?:[^/]+\/)*[^/]+\.(?=[\w-]{0,7}[A-Z0-9])[\w-]{8}(?:_[\w-]+)?(?:\.[A-Za-z0-9]+)+$/;

// Create React App and Docusaurus use webpack content hashes in these folders.
const WEBPACK_HASHED_ASSET_PATH =
	/^\/(?:static|assets)\/(?:js|css)\/[^/]+\.[a-f0-9]{8}(?:\.chunk)?\.(?:js|css)(?:\.map)?$/;
const WEBPACK_HASHED_MEDIA_PATH =
	/^\/(?:static\/media|assets\/(?:images|fonts|files|media))\/[^/]+[.-](?:[a-f0-9]{8}|[a-f0-9]{32})\.[A-Za-z0-9]+$/;

/**
 * Whether a served asset path is content-hashed by its framework, so its bytes
 * never change under the same URL.
 */
export function isImmutableAssetPath(path: string): boolean {
	if (
		path.startsWith("/_next/static/") ||
		path.startsWith("/_app/immutable/")
	) {
		return true;
	}
	// Nuxt's build metadata (`/_nuxt/builds/latest.json`) changes per deploy.
	if (path.startsWith("/_nuxt/")) {
		return !path.startsWith("/_nuxt/builds/");
	}
	return (
		VITE_HASHED_ASSET_PATH.test(path) ||
		ASTRO_HASHED_ASSET_PATH.test(path) ||
		WEBPACK_HASHED_ASSET_PATH.test(path) ||
		WEBPACK_HASHED_MEDIA_PATH.test(path)
	);
}

function isMediaAssetPath(path: string): boolean {
	const name = path.slice(path.lastIndexOf("/") + 1);
	const dot = name.lastIndexOf(".");
	return (
		dot > 0 && MEDIA_ASSET_EXTENSIONS.has(name.slice(dot + 1).toLowerCase())
	);
}

/**
 * Hashed build output is cached for a year and other media for an hour (four
 * at the edge). HTML, scripts, styles and data must match the deployment that
 * references them, so they are revalidated on every request.
 */
export function getAssetCacheControl(path: string): string {
	if (isImmutableAssetPath(path)) {
		return IMMUTABLE_ASSET_CACHE_CONTROL;
	}
	return isMediaAssetPath(path)
		? MEDIA_ASSET_CACHE_CONTROL
		: REVALIDATE_ASSET_CACHE_CONTROL;
}

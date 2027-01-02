const ASSET_CONTENT_TYPES: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".htm": "text/html; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".txt": "text/plain; charset=utf-8",
	".md": "text/markdown; charset=utf-8",
	".csv": "text/csv; charset=utf-8",
	".vtt": "text/vtt; charset=utf-8",
	".js": "application/javascript; charset=utf-8",
	".mjs": "application/javascript; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".map": "application/json; charset=utf-8",
	".webmanifest": "application/manifest+json; charset=utf-8",
	".xml": "application/xml; charset=utf-8",
	".rss": "application/rss+xml; charset=utf-8",
	".atom": "application/atom+xml; charset=utf-8",
	".svg": "image/svg+xml",
	".avif": "image/avif",
	".bmp": "image/bmp",
	".gif": "image/gif",
	".ico": "image/x-icon",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".png": "image/png",
	".webp": "image/webp",
	".eot": "application/vnd.ms-fontobject",
	".otf": "font/otf",
	".ttf": "font/ttf",
	".woff": "font/woff",
	".woff2": "font/woff2",
	".aac": "audio/aac",
	".flac": "audio/flac",
	".m4a": "audio/mp4",
	".mp3": "audio/mpeg",
	".oga": "audio/ogg",
	".ogg": "audio/ogg",
	".opus": "audio/ogg",
	".wav": "audio/wav",
	".m4v": "video/mp4",
	".mov": "video/quicktime",
	".mp4": "video/mp4",
	".ogv": "video/ogg",
	".webm": "video/webm",
	".pdf": "application/pdf",
	".wasm": "application/wasm",
	".zip": "application/zip",
	".gz": "application/gzip",
};

function assetExtension(path: string): string {
	const dot = path.lastIndexOf(".");
	return dot > path.lastIndexOf("/") + 1 ? path.slice(dot).toLowerCase() : "";
}

export function getAssetContentType(path: string): string {
	return (
		ASSET_CONTENT_TYPES[assetExtension(path)] ?? "application/octet-stream"
	);
}

// This set is part of the on-disk format. New extensions need a new version:
// handlers must never request offsets into a previous build's gzip stream.
export const STATIC_ASSET_ENCODING = "raw-media-v1";
const RAW_MEDIA_V1 = new Set([
	".avif",
	".gif",
	".ico",
	".jpeg",
	".jpg",
	".png",
	".webp",
	".woff",
	".woff2",
	".aac",
	".flac",
	".m4a",
	".mp3",
	".oga",
	".ogg",
	".opus",
	".wav",
	".m4v",
	".mov",
	".mp4",
	".ogv",
	".webm",
	".pdf",
	".zip",
	".gz",
]);

export function isRawStaticAsset(
	path: string,
	encoding: string | undefined,
): boolean {
	return (
		encoding === STATIC_ASSET_ENCODING && RAW_MEDIA_V1.has(assetExtension(path))
	);
}

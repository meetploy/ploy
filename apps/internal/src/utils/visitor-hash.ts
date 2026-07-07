import crypto from "node:crypto";

const VISITOR_HASH_SALT =
	process.env.VISITOR_HASH_SALT ?? "default-salt-change-in-production";

/**
 * Hash visitor identity (IP + user agent) for unique visitor tracking.
 * Uses SHA-256 with a global salt to anonymize the data.
 */
export function hashVisitor(ip: string, userAgent: string): string {
	const combined = `${ip}:${userAgent}`;
	return crypto
		.createHash("sha256")
		.update(combined + VISITOR_HASH_SALT)
		.digest("hex")
		.substring(0, 32);
}

/**
 * Content type mapping from file extensions.
 * Used to infer response content type when not available from response headers.
 */
const EXTENSION_CONTENT_TYPE_MAP: Record<string, string> = {
	html: "text/html",
	htm: "text/html",
	js: "application/javascript",
	mjs: "application/javascript",
	cjs: "application/javascript",
	css: "text/css",
	json: "application/json",
	xml: "application/xml",
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	gif: "image/gif",
	svg: "image/svg+xml",
	webp: "image/webp",
	ico: "image/x-icon",
	woff: "font/woff",
	woff2: "font/woff2",
	ttf: "font/ttf",
	otf: "font/otf",
	eot: "application/vnd.ms-fontobject",
	pdf: "application/pdf",
	mp4: "video/mp4",
	webm: "video/webm",
	mp3: "audio/mpeg",
	wav: "audio/wav",
	txt: "text/plain",
	md: "text/markdown",
	csv: "text/csv",
};

/**
 * Infer content type from URL path based on file extension.
 * If no extension is found or extension is unknown, assumes text/html (typical for routes).
 */
export function inferContentType(path: string): string {
	// Extract the pathname without query string
	const pathname = path.split("?")[0];

	// Get the last segment after the last /
	const lastSegment = pathname.split("/").pop() ?? "";

	// Check if it has a file extension
	const dotIndex = lastSegment.lastIndexOf(".");
	if (dotIndex === -1 || dotIndex === lastSegment.length - 1) {
		// No extension or ends with dot - likely a route, assume HTML
		return "text/html";
	}

	const ext = lastSegment.substring(dotIndex + 1).toLowerCase();
	return EXTENSION_CONTENT_TYPE_MAP[ext] ?? "text/html";
}

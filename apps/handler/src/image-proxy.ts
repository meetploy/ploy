import { formatError } from "@/error.js";
import {
	assetObjectKey,
	createS3Client,
	getS3Config,
	hasDotSegment,
	MIME_TYPES,
	type S3EnvBindings,
} from "@/load.js";

interface InternetBinding {
	fetch: (url: string | Request, init?: RequestInit) => Promise<Response>;
}

interface ImageProxyOptions {
	imageUrl: string;
	fsDir: string;
	env: S3EnvBindings & {
		internet?: InternetBinding;
		s3?: {
			fetch: (url: string | Request, init?: RequestInit) => Promise<Response>;
		};
	};
}

const LOCAL_IMAGE_ORIGIN = "http://image.local";
const PRIVATE_NEXT_CACHE_PREFIX = "/cdn-cgi/_next_cache";

/**
 * Path of a relative image inside the deployment's assets, or null when the
 * URL could leave them: another origin (`//host`), a dot segment (decoded
 * from `%2F..%2F` too), or the private Next.js cache.
 */
export function localImageAssetPath(imageUrl: string): string | null {
	if (!imageUrl.startsWith("/")) {
		return null;
	}
	let path: string;
	try {
		const url = new URL(imageUrl, LOCAL_IMAGE_ORIGIN);
		if (url.origin !== LOCAL_IMAGE_ORIGIN) {
			return null;
		}
		path = decodeURIComponent(url.pathname);
	} catch {
		return null;
	}
	const collapsed = path.replace(/\/+/g, "/");
	if (
		hasDotSegment(path) ||
		collapsed === PRIVATE_NEXT_CACHE_PREFIX ||
		collapsed.startsWith(`${PRIVATE_NEXT_CACHE_PREFIX}/`)
	) {
		return null;
	}
	return path;
}

/**
 * Handles Next.js image optimization proxy requests.
 * Supports both internal (relative) and external (absolute) image URLs.
 */
export async function handleImageProxy(
	options: ImageProxyOptions,
): Promise<Response> {
	const { imageUrl, fsDir, env } = options;

	// Check if the URL is absolute (external image)
	const isAbsoluteUrl =
		imageUrl.startsWith("http://") || imageUrl.startsWith("https://");

	if (isAbsoluteUrl) {
		// For external images, fetch from the internet
		if (!env.internet) {
			return new Response("External image fetching not supported", {
				status: 500,
			});
		}

		try {
			const response = await env.internet.fetch(imageUrl);
			if (!response.ok) {
				await response.body?.cancel();
				return new Response("External image not found", { status: 404 });
			}

			// The response is served from the deployment's own origin, so only
			// images pass: anything else (HTML, scripts) would run as that site.
			const contentType = response.headers.get("content-type") ?? "";
			if (!contentType.trim().toLowerCase().startsWith("image/")) {
				await response.body?.cancel();
				return new Response("The requested resource isn't a valid image", {
					status: 400,
				});
			}

			const content = await response.arrayBuffer();
			return new Response(content, {
				status: 200,
				headers: {
					"Content-Type": contentType,
					"Cache-Control": "public, max-age=31536000, immutable",
					// SVG may carry script; keep it inert like Next.js does.
					"Content-Security-Policy":
						"script-src 'none'; frame-src 'none'; sandbox;",
					"X-Content-Type-Options": "nosniff",
				},
			});
		} catch (error) {
			const formattedError = formatError(error);
			// eslint-disable-next-line no-console
			console.error("Failed to fetch external image:", formattedError);
			return new Response("Failed to fetch external image", { status: 500 });
		}
	}

	const imagePath = localImageAssetPath(imageUrl);
	if (!imagePath) {
		return new Response("Invalid url parameter", { status: 400 });
	}

	// For internal images, fetch from assets
	const s3Config = getS3Config(env);
	if (!s3Config) {
		throw new Error("S3 configuration is required");
	}

	const assetPath = assetObjectKey(fsDir, imagePath);
	if (!assetPath) {
		return new Response("Image not found", { status: 404 });
	}

	const s3Client = createS3Client(s3Config, env.s3);

	let body: ReadableStream<Uint8Array> | null = null;
	let contentEncoding: string | null = null;
	try {
		const response = await s3Client.getObjectResponse(assetPath);
		if (response) {
			body = response.body;
			contentEncoding = response.headers.get("content-encoding");
		}
	} catch (error) {
		const formattedError = formatError(error);
		// eslint-disable-next-line no-console
		console.error("Failed to fetch image from S3:", formattedError);
	}

	if (!body) {
		return new Response("Image not found", { status: 404 });
	}

	const ext = imagePath.substring(imagePath.lastIndexOf("."));
	const contentType = MIME_TYPES[ext] ?? "application/octet-stream";

	const headers: Record<string, string> = {
		"Content-Type": contentType,
		"Cache-Control": "public, max-age=31536000, immutable",
	};

	if (contentEncoding) {
		headers["Content-Encoding"] = contentEncoding;
	}

	return new Response(body, {
		status: 200,
		headers,
	});
}

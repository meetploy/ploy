import { formatError } from "@/error.js";
import {
	assetObjectKey,
	createS3Client,
	getS3Config,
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
				return new Response("External image not found", { status: 404 });
			}

			const content = await response.arrayBuffer();
			const contentType =
				response.headers.get("content-type") ?? "application/octet-stream";

			return new Response(content, {
				status: 200,
				headers: {
					"Content-Type": contentType,
					"Cache-Control": "public, max-age=31536000, immutable",
				},
			});
		} catch (error) {
			const formattedError = formatError(error);
			// eslint-disable-next-line no-console
			console.error("Failed to fetch external image:", formattedError);
			return new Response("Failed to fetch external image", { status: 500 });
		}
	}

	// For internal images, fetch from assets
	const s3Config = getS3Config(env);
	if (!s3Config) {
		throw new Error("S3 configuration is required");
	}

	const assetPath = assetObjectKey(fsDir, imageUrl);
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

	const ext = imageUrl.substring(imageUrl.lastIndexOf("."));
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

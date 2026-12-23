import { formatError } from "@/error.js";
import {
	assetObjectKey,
	createS3Client,
	getS3Config,
	hasDotSegment,
	MIME_TYPES,
	type S3EnvBindings,
	isPrivateNextJsCachePath,
} from "@/load.js";

interface InternetBinding {
	fetch: (url: string | Request, init?: RequestInit) => Promise<Response>;
}

interface ImageProxyOptions {
	imageUrl: string;
	method: string;
	fsDir: string;
	env: S3EnvBindings & {
		internet?: InternetBinding;
		s3?: {
			fetch: (url: string | Request, init?: RequestInit) => Promise<Response>;
		};
	};
}

/** Enough of an image to recognize its type. */
const IMAGE_SIGNATURE_BYTES = 4096;

const LOCAL_IMAGE_ORIGIN = "http://image.local";

/**
 * Path of a relative image inside the deployment's assets, or null when the
 * URL could leave them: another origin (`//host`), a dot segment (decoded
 * from `%2F..%2F` too), or the private Next.js cache.
 */
export function localImageAssetPath(imageUrl: string): string | null {
	if (!imageUrl.startsWith("/")) {
		return null;
	}
	let url: URL;
	let path: string;
	try {
		url = new URL(imageUrl, LOCAL_IMAGE_ORIGIN);
		path = decodeURIComponent(url.pathname);
	} catch {
		return null;
	}
	if (
		url.origin !== LOCAL_IMAGE_ORIGIN ||
		hasDotSegment(path) ||
		isPrivateNextJsCachePath(url.pathname)
	) {
		return null;
	}
	return path;
}

const IMAGE_CONTENT_TYPE = /^\s*(image\/[a-z0-9][\w!#$&^.+-]*)\s*(?:;|$)/i;

/**
 * The bare image MIME type of an external response, or null when it is not
 * exactly one image type. Browsers read a list such as
 * `image/png, text/html` (also what duplicate headers combine into) as its
 * last type, so a list never passes and only the parsed type is forwarded.
 */
export function externalImageContentType(header: string | null): string | null {
	if (!header || header.includes(",")) {
		return null;
	}
	const match = IMAGE_CONTENT_TYPE.exec(header);
	return match?.[1] ? match[1].toLowerCase() : null;
}

/**
 * Reads the first bytes of a body, at least `IMAGE_SIGNATURE_BYTES` unless it
 * is shorter, and returns them with a stream of the whole body. The rest is
 * read only as fast as the client takes it.
 */
async function peekBody(body: ReadableStream<Uint8Array> | null): Promise<{
	head: Uint8Array;
	stream: ReadableStream<Uint8Array>;
}> {
	const reader = body?.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	let ended = !reader;
	while (reader && !ended && size < IMAGE_SIGNATURE_BYTES) {
		const { done, value } = await reader.read();
		ended = done;
		if (value) {
			chunks.push(value);
			size += value.byteLength;
		}
	}
	const head = new Uint8Array(size);
	let offset = 0;
	for (const chunk of chunks) {
		head.set(chunk, offset);
		offset += chunk.byteLength;
	}
	const stream = new ReadableStream<Uint8Array>(
		{
			start(controller) {
				if (size > 0) {
					controller.enqueue(head);
				}
				if (ended) {
					controller.close();
				}
			},
			async pull(controller) {
				const next = await reader?.read();
				if (!next || next.done) {
					controller.close();
					return;
				}
				controller.enqueue(next.value);
			},
			async cancel(reason) {
				await reader?.cancel(reason);
			},
		},
		{ highWaterMark: 0 },
	);
	return { head, stream };
}

const LONG_CACHE = "public, max-age=31536000, immutable";
/**
 * For a response that breaks off when its source stops early. Compressing it
 * would lose that: a compressed response always ends like a complete one.
 */
const LONG_CACHE_AS_IS = `${LONG_CACHE}, no-transform`;
/** For a response whose end alone does not show that it is complete. */
const SHORT_CACHE = "public, max-age=60";

/**
 * The size of the body as this worker reads it, or null when it is not known:
 * a compressed body is unpacked on the way, so its length says nothing.
 */
function knownBodySize(headers: Headers): number | null {
	const length = headers.get("content-length") ?? "";
	return /^\d+$/.test(length) && !headers.has("content-encoding")
		? Number(length)
		: null;
}

/**
 * Gives a body its size, so that a source that stops early breaks off the
 * response too instead of ending it. Only workerd has FixedLengthStream.
 */
function withSize(
	body: ReadableStream<Uint8Array>,
	size: number,
): ReadableStream<Uint8Array> {
	const { FixedLengthStream } = globalThis as {
		FixedLengthStream?: new (
			length: number,
		) => TransformStream<Uint8Array, Uint8Array>;
	};
	return FixedLengthStream
		? body.pipeThrough(new FixedLengthStream(size))
		: body;
}

/**
 * Handles Next.js image optimization proxy requests.
 * Supports both internal (relative) and external (absolute) image URLs.
 */
export async function handleImageProxy(
	options: ImageProxyOptions,
): Promise<Response> {
	const { imageUrl, method, fsDir, env } = options;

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
			// Like Next.js, trust the bytes over the header: buckets often serve
			// images as `binary/octet-stream` or without a content type.
			const { head, stream } = await peekBody(response.body);
			const contentType =
				detectImageContentType(head) ??
				externalImageContentType(response.headers.get("content-type"));
			if (!contentType) {
				await stream.cancel();
				return new Response("The requested resource isn't a valid image", {
					status: 400,
				});
			}

			const size = knownBodySize(response.headers);
			let body: ReadableStream<Uint8Array> | null = null;
			if (method === "HEAD") {
				await stream.cancel();
			} else {
				body = size === null ? stream : withSize(stream, size);
			}
			return new Response(body, {
				status: 200,
				headers: {
					"Content-Type": contentType,
					// The runtime takes it from the body, which HEAD has none of.
					...(size !== null &&
						method === "HEAD" && { "Content-Length": String(size) }),
					"Cache-Control": size === null ? SHORT_CACHE : LONG_CACHE_AS_IS,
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
		"Cache-Control": LONG_CACHE,
	};

	if (contentEncoding) {
		headers["Content-Encoding"] = contentEncoding;
	}

	return new Response(body, {
		status: 200,
		headers,
	});
}
function startsWith(
	bytes: Uint8Array,
	signature: readonly (number | null)[],
	offset = 0,
): boolean {
	return signature.every(
		(byte, index) => byte === null || bytes[offset + index] === byte,
	);
}

function hasFtypBrand(bytes: Uint8Array, brand: string): boolean {
	if (bytes.byteLength < 12) {
		return false;
	}
	const boxSize = new DataView(
		bytes.buffer,
		bytes.byteOffset,
		bytes.byteLength,
	).getUint32(0);
	return (
		boxSize >= 16 &&
		boxSize <= bytes.byteLength &&
		startsWith(bytes, [0x66, 0x74, 0x79, 0x70], 4) &&
		startsWith(bytes, Array.from(new TextEncoder().encode(brand)), 8)
	);
}

/**
 * Image type from the file signature, mirroring Next.js's image optimizer,
 * which ignores the upstream content type.
 */
export function detectImageContentType(bytes: Uint8Array): string | null {
	if (startsWith(bytes, [0xff, 0xd8, 0xff])) {
		return "image/jpeg";
	}
	if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
		return "image/png";
	}
	if (startsWith(bytes, [0x47, 0x49, 0x46, 0x38])) {
		return "image/gif";
	}
	if (
		startsWith(bytes, [
			0x52,
			0x49,
			0x46,
			0x46,
			null,
			null,
			null,
			null,
			0x57,
			0x45,
			0x42,
			0x50,
		])
	) {
		return "image/webp";
	}
	if (
		startsWith(bytes, [0x3c, 0x3f, 0x78, 0x6d, 0x6c]) ||
		startsWith(bytes, [0x3c, 0x73, 0x76, 0x67])
	) {
		return "image/svg+xml";
	}
	if (hasFtypBrand(bytes, "avif")) {
		return "image/avif";
	}
	if (startsWith(bytes, [0x00, 0x00, 0x01, 0x00])) {
		return "image/x-icon";
	}
	if (startsWith(bytes, [0x69, 0x63, 0x6e, 0x73])) {
		return "image/x-icns";
	}
	if (startsWith(bytes, [0x49, 0x49, 0x2a, 0x00])) {
		return "image/tiff";
	}
	if (startsWith(bytes, [0x42, 0x4d])) {
		return "image/bmp";
	}
	if (hasFtypBrand(bytes, "heic")) {
		return "image/heic";
	}
	return null;
}

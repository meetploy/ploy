import {
	createS3Client,
	getS3Config,
	MIME_TYPES,
	type S3EnvBindings,
} from "@/load.js";

interface FilesBinding {
	fetch: (url: string, init?: RequestInit) => Promise<Response>;
}

interface InternetBinding {
	fetch: (url: string | Request, init?: RequestInit) => Promise<Response>;
}

interface ImageProxyOptions {
	imageUrl: string;
	fsDir: string;
	env: S3EnvBindings & {
		files?: FilesBinding;
		internet?: InternetBinding;
		s3?: {
			fetch: (url: string | Request, init?: RequestInit) => Promise<Response>;
		};
	};
	method?: string;
}

/**
 * Handles Next.js image optimization proxy requests.
 * Supports both internal (relative) and external (absolute) image URLs.
 */
export async function handleImageProxy(
	options: ImageProxyOptions,
): Promise<Response> {
	const { imageUrl, fsDir, env, method = "GET" } = options;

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
				response.headers.get("content-type") || "application/octet-stream";

			return new Response(content, {
				status: 200,
				headers: {
					"Content-Type": contentType,
					"Cache-Control": "public, max-age=31536000, immutable",
				},
			});
		} catch (error) {
			// eslint-disable-next-line no-console
			console.error("Failed to fetch external image:", error);
			return new Response("Failed to fetch external image", { status: 500 });
		}
	}

	// For internal images, fetch from assets
	let content: ArrayBuffer | null = null;

	const s3Config = getS3Config(env);
	if (s3Config) {
		const s3Client = createS3Client(s3Config, env.s3);
		const assetPath = fsDir + "assets" + imageUrl;

		try {
			const response = await s3Client.getObjectResponse(assetPath);
			if (response) {
				content = await response.arrayBuffer();
			}
		} catch (error) {
			// eslint-disable-next-line no-console
			console.error("Failed to fetch image from S3:", error);
		}
	} else if (env.files) {
		try {
			const response = await env.files.fetch(
				"http://dummy/" + fsDir + "assets" + imageUrl,
				{ method },
			);
			if (response.ok) {
				content = await response.arrayBuffer();
			}
		} catch (error) {
			// eslint-disable-next-line no-console
			console.error("Failed to fetch image from files:", error);
		}
	}

	if (!content) {
		return new Response("Image not found", { status: 404 });
	}

	const ext = imageUrl.substring(imageUrl.lastIndexOf("."));
	const contentType = MIME_TYPES[ext] || "application/octet-stream";

	return new Response(content, {
		status: 200,
		headers: {
			"Content-Type": contentType,
			"Cache-Control": "public, max-age=31536000, immutable",
		},
	});
}

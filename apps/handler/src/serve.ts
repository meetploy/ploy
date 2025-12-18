import { resolveDeployment } from "@/api.js";
import { createD1Binding } from "@/d1-client.js";
import { handleImageProxy } from "@/image-proxy.js";
import {
	createS3Client,
	getS3Config,
	loadModulesFromFiles,
	MIME_TYPES,
} from "@/load.js";
import { createToken } from "@/token.js";

import type { ResolvedDeployment } from "@/api.js";
import type { S3mini } from "@steebchen/s3mini";

interface CachedValue<T> {
	value: T;
	expiration: number;
}

interface Fetcher {
	fetch: (url: string | Request, init?: RequestInit) => Promise<Response>;
}

interface Env {
	loader: {
		get: (id: string, factory: () => Promise<WorkerConfig>) => Worker;
	};
	internal: Fetcher;
	ai: Fetcher;
	outbound: Fetcher;
	s3: Fetcher;
	internet: Fetcher;
	d1: Fetcher;
	primary: Fetcher;
	tail: any;
	memoryCache: {
		read: <T>(
			key: string,
			factory: (key: string) => Promise<CachedValue<T>>,
		) => Promise<T>;
	};
	S3_BUCKET?: string;
	S3_ENDPOINT?: string;
	S3_REGION?: string;
	S3_ACCESS_KEY_ID?: string;
	S3_SECRET_ACCESS_KEY?: string;
	D1_STORAGE_DIR?: string;
	REGION?: string;
	D1_PRIMARY_REGION?: string;
}

interface WorkerConfig {
	compatibilityDate: string;
	compatibilityFlags: string[];
	mainModule: string;
	modules: Record<string, { js?: string; cjs?: string; data?: ArrayBuffer }>;
	env: Record<string, unknown>;
	globalOutbound: Fetcher;
}

interface Worker {
	getEntrypoint: () => {
		fetch: (request: Request) => Promise<Response>;
	};
}

interface AssetResponse {
	content: ArrayBuffer;
	contentEncoding?: string;
}

async function fetchAssetFromS3(
	s3Client: S3mini,
	assetPath: string,
): Promise<AssetResponse | null> {
	try {
		const response = await s3Client.getObjectResponse(assetPath);
		if (!response) {
			return null;
		}
		const content = await response.arrayBuffer();
		const contentEncoding = response.headers.get("content-encoding");
		return {
			content,
			contentEncoding: contentEncoding || undefined,
		};
	} catch (error) {
		// eslint-disable-next-line no-console
		console.error(
			"fetchAssetFromS3 error:",
			error,
			"message:",
			(error as Error)?.message,
			"stack:",
			(error as Error)?.stack,
		);
		return null;
	}
}

// noinspection JSUnusedGlobalSymbols
export default {
	async fetch(event: Request, env: Env, _ctx: unknown): Promise<Response> {
		const url = new URL(event.url);
		const pathname = decodeURIComponent(url.pathname);
		const host = url.hostname;

		if (host.startsWith("localhost")) {
			if (pathname === "/") {
				return new Response("OK");
			}
			return new Response("Not Found", { status: 404 });
		}

		let deployment: ResolvedDeployment | null;
		try {
			// Cache the deployment resolution for 5 seconds
			deployment = await env.memoryCache.read(
				`deployment:${host}`,
				async () => {
					const resolved = await resolveDeployment(host, env.internal);
					return {
						value: resolved,
						expiration: Date.now() + 5000, // 5 seconds TTL
					};
				},
			);
		} catch (error) {
			// eslint-disable-next-line no-console
			console.error("Failed to resolve deployment", {
				hostname: host,
				error,
			});
			throw new Error("Failed to resolve deployment", { cause: error });
		}

		if (!deployment) {
			return new Response("Deployment not found", { status: 404 });
		}

		const { projectId, deploymentId, projectKind, environmentVariables } =
			deployment;
		let id = `d-${projectId}-${deploymentId}`;
		const fsDir = `sites/${projectId}/${deploymentId}/`;

		// Region-based routing for D1 databases
		const currentRegion = env.REGION || "us-central1";
		const d1PrimaryRegion = env.D1_PRIMARY_REGION || "us-central1";

		// Check if this deployment uses D1
		const usesD1 = deployment.usesD1 || false;

		// Forward to primary region if deployment uses D1 and we're not in primary region
		if (usesD1 && currentRegion !== d1PrimaryRegion) {
			// Forward entire request to primary region
			return await env.primary.fetch(event.url, {
				method: event.method,
				headers: event.headers,
				body: event.body,
			});
		}

		// For static projects, serve files directly from the assets directory
		if (projectKind === "static") {
			// Try to serve the requested file
			let filePath = pathname;

			// If no extension, try index.html
			const hasExtension = pathname.includes(".") && !pathname.endsWith("/");
			if (!hasExtension) {
				filePath = pathname.endsWith("/")
					? pathname + "index.html"
					: pathname + "/index.html";
			}

			const s3Config = getS3Config(env);
			if (!s3Config) {
				throw new Error("S3 configuration is required");
			}

			const s3Client = createS3Client(s3Config, env.s3);
			const assetPath = fsDir + "assets" + filePath;
			const asset = await fetchAssetFromS3(s3Client, assetPath);

			if (asset) {
				const ext = filePath.substring(filePath.lastIndexOf("."));
				const contentType = MIME_TYPES[ext] || "application/octet-stream";

				const headers: Record<string, string> = {
					"Content-Type": contentType,
				};

				if (asset.contentEncoding) {
					headers["Content-Encoding"] = asset.contentEncoding;
				}

				return new Response(asset.content, {
					status: 200,
					headers,
				});
			}

			// If the file is not found and no extension, fallback to root index.html (for SPAs)
			if (!hasExtension) {
				const fallbackAssetPath = fsDir + "assets/index.html";
				const fallbackAsset = await fetchAssetFromS3(
					s3Client,
					fallbackAssetPath,
				);

				if (fallbackAsset) {
					const headers: Record<string, string> = {
						"Content-Type": "text/html",
					};

					if (fallbackAsset.contentEncoding) {
						headers["Content-Encoding"] = fallbackAsset.contentEncoding;
					}

					return new Response(fallbackAsset.content, {
						status: 200,
						headers,
					});
				}
			}

			return new Response("Not Found", { status: 404 });
		}

		// For dynamic projects, serve assets if they match specific patterns
		const hasExtension = pathname.includes(".") && !pathname.endsWith("/");

		// Handle Next.js image optimization requests with pass-through proxy
		if (pathname === "/_next/image") {
			const imageUrl = url.searchParams.get("url");
			if (!imageUrl) {
				return new Response("Missing url parameter", { status: 400 });
			}

			return await handleImageProxy({
				imageUrl,
				fsDir,
				env,
			});
		}

		if (pathname.startsWith("/_next/") || hasExtension) {
			const s3Config = getS3Config(env);
			if (!s3Config) {
				throw new Error("S3 configuration is required");
			}

			const s3Client = createS3Client(s3Config, env.s3);
			const assetPath = fsDir + "assets" + pathname;
			const asset = await fetchAssetFromS3(s3Client, assetPath);

			if (asset) {
				const ext = pathname.substring(pathname.lastIndexOf("."));
				const contentType = MIME_TYPES[ext] || "application/octet-stream";

				const headers: Record<string, string> = {
					"Content-Type": contentType,
				};

				if (asset.contentEncoding) {
					headers["Content-Encoding"] = asset.contentEncoding;
				}

				return new Response(asset.content, {
					status: 200,
					headers,
				});
			}
		}

		let worker = env.loader.get(id, async () => {
			const modules = await loadModulesFromFiles(fsDir, env);

			// The bundled worker.js is now loaded directly
			// Find the worker.js module key, fallback to index.js for simple workers
			const workerKey =
				Object.keys(modules).find((key) => key.endsWith("worker.js")) ||
				Object.keys(modules).find((key) => key.endsWith("index.js"));

			if (!workerKey) {
				throw new Error("Bundled worker.js or index.js not found in modules");
			}

			return {
				compatibilityDate: "2025-09-15",
				compatibilityFlags: [
					"nodejs_compat",
					"nodejs_als",
					"enable_nodejs_http_modules",
					"enable_nodejs_fs_module",
					"enable_nodejs_vm_module",
					"enable_nodejs_process_v2",
					"enable_nodejs_tty_module",
					"enable_nodejs_punycode_module",
					"experimental",
				],

				allowExperimental: true,
				mainModule: workerKey,

				modules,

				env: {
					...environmentVariables,
					// Base AI URL and separate token for secure billing context
					AI_URL: "http://ai/v1",
					AI_TOKEN: await createToken(projectId, deploymentId),
					// Only inject D1 binding if in primary region
					...(currentRegion === d1PrimaryRegion
						? {
								DB: createD1Binding(projectId, env.d1),
							}
						: {}),
				},

				// Outbound worker handles AI routing and internet access
				globalOutbound: env.outbound,

				tails: [env.tail],
			};
		});

		let defaultEntrypoint = worker.getEntrypoint();
		return await defaultEntrypoint.fetch(event);
	},
};

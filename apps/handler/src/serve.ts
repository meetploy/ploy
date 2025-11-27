import { resolveDeployment } from "@/api.js";
import { handleImageProxy } from "@/image-proxy.js";
import {
	createS3Client,
	getS3Config,
	loadModulesFromFiles,
	MIME_TYPES,
} from "@/load.js";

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

async function fetchAssetFromS3(
	s3Client: S3mini,
	assetPath: string,
): Promise<ArrayBuffer | null> {
	try {
		const response = await s3Client.getObjectResponse(assetPath);
		if (!response) {
			return null;
		}
		return await response.arrayBuffer();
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
			const content = await fetchAssetFromS3(s3Client, assetPath);

			if (content) {
				const ext = filePath.substring(filePath.lastIndexOf("."));
				const contentType = MIME_TYPES[ext] || "application/octet-stream";

				return new Response(content, {
					status: 200,
					headers: {
						"Content-Type": contentType,
					},
				});
			}

			// If the file is not found and no extension, fallback to root index.html (for SPAs)
			if (!hasExtension) {
				const fallbackAssetPath = fsDir + "assets/index.html";
				const fallbackContent = await fetchAssetFromS3(
					s3Client,
					fallbackAssetPath,
				);

				if (fallbackContent) {
					return new Response(fallbackContent, {
						status: 200,
						headers: {
							"Content-Type": "text/html",
						},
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
			const content = await fetchAssetFromS3(s3Client, assetPath);

			if (content) {
				const ext = pathname.substring(pathname.lastIndexOf("."));
				const contentType = MIME_TYPES[ext] || "application/octet-stream";

				return new Response(content, {
					status: 200,
					headers: {
						"Content-Type": contentType,
					},
				});
			}
		}

		// Create a per-deployment AI wrapper service that auto-injects headers
		const aiWrapperId = `ai-${projectId}-${deploymentId}`;
		const aiWrapper = env.loader.get(aiWrapperId, async () => {
			const aiWrapperCode = `
				export default {
					async fetch(request, env) {
						// Clone headers and add project context
						const headers = new Headers(request.headers);
						headers.set("X-Ploy-Project-Id", ${JSON.stringify(projectId)});
						headers.set("X-Ploy-Deployment-Id", ${JSON.stringify(deploymentId)});

						// Forward to the internal AI service
						return env.ai.fetch(new Request(request.url, {
							method: request.method,
							headers,
							body: request.body,
						}));
					}
				};
			`;

			return {
				compatibilityDate: "2025-09-15",
				compatibilityFlags: [],
				mainModule: "ai-wrapper.js",
				modules: {
					"ai-wrapper.js": { js: aiWrapperCode },
				},
				env: {
					ai: env.ai,
				},
				globalOutbound: env.internet,
			};
		});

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
					// AI service binding with auto-injected project headers
					AI: aiWrapper,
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

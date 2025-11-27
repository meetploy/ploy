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

interface Env {
	files: {
		fetch: (url: string, init?: RequestInit) => Promise<Response>;
	};
	loader: {
		get: (id: string, factory: () => Promise<WorkerConfig>) => Worker;
	};
	internal: {
		fetch: (url: string | Request, init?: RequestInit) => Promise<Response>;
	};
	ai: {
		fetch: (url: string | Request, init?: RequestInit) => Promise<Response>;
	};
	s3: {
		fetch: (url: string | Request, init?: RequestInit) => Promise<Response>;
	};
	internet: {
		fetch: (url: string | Request, init?: RequestInit) => Promise<Response>;
	};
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
	globalOutbound: {
		fetch: (url: string | Request, init?: RequestInit) => Promise<Response>;
	} | null;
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
		const host = url.host;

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

			let content: ArrayBuffer | null = null;

			const s3Config = getS3Config(env);
			if (s3Config) {
				const s3Client = createS3Client(s3Config, env.s3);
				const assetPath = fsDir + "assets" + filePath;
				content = await fetchAssetFromS3(s3Client, assetPath);
			} else {
				const response = await env.files.fetch(
					"http://dummy/" + fsDir + "assets" + filePath,
					{
						method: event.method,
					},
				);
				if (response.ok) {
					content = await response.arrayBuffer();
				}
			}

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
				let fallbackContent: ArrayBuffer | null = null;

				const s3Config = getS3Config(env);
				if (s3Config) {
					const s3Client = createS3Client(s3Config, env.s3);
					const assetPath = fsDir + "assets/index.html";
					fallbackContent = await fetchAssetFromS3(s3Client, assetPath);
				} else {
					const response = await env.files.fetch(
						"http://dummy/" + fsDir + "assets/index.html",
						{
							method: event.method,
						},
					);
					if (response.ok) {
						fallbackContent = await response.arrayBuffer();
					}
				}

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
				method: event.method,
			});
		}

		if (pathname.startsWith("/_next/") || hasExtension) {
			let content: ArrayBuffer | null = null;

			const s3Config = getS3Config(env);
			if (s3Config) {
				const s3Client = createS3Client(s3Config, env.s3);
				const assetPath = fsDir + "assets" + pathname;
				content = await fetchAssetFromS3(s3Client, assetPath);
			} else if (env.files) {
				const response = await env.files.fetch(
					"http://dummy/" + fsDir + "assets" + pathname,
					{
						method: event.method,
					},
				);
				if (response.ok) {
					content = await response.arrayBuffer();
				}
			}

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

		const createAiBinding = (projectId: string, deploymentId: string) => ({
			fetch: async (
				url: string | Request,
				init?: RequestInit,
			): Promise<Response> => {
				const urlString = typeof url === "string" ? url : url.url;
				const urlObj = new URL(urlString, "http://ai");
				const path = urlObj.pathname + urlObj.search;

				const headers = new Headers(init?.headers);
				headers.set("X-Ploy-Project-Id", projectId);
				headers.set("X-Ploy-Deployment-Id", deploymentId);

				return await env.ai.fetch(`http://ai${path}`, {
					...init,
					headers,
				});
			},
		});

		let worker = env.loader.get(id, async () => {
			const modules = await loadModulesFromFiles(env.files, fsDir, env);

			// The bundled worker.js is now loaded directly
			// Find the worker.js module key
			const workerKey = Object.keys(modules).find((key) =>
				key.endsWith("worker.js"),
			);

			if (!workerKey) {
				throw new Error("Bundled worker.js not found in modules");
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
					ai: createAiBinding(projectId, deploymentId),
				},

				// Allow internet access for fetch() calls
				globalOutbound: env.internet,

				tails: [env.tail],
			};
		});

		let defaultEntrypoint = worker.getEntrypoint();
		return await defaultEntrypoint.fetch(event);
	},
};

import { S3mini } from "@steebchen/s3mini";

import { resolveDeployment } from "@/api.js";
import {
	loadModulesFromFiles,
	MIME_TYPES,
	type S3EnvBindings,
} from "@/load.js";

import { logger } from "@ploy/logger/workerd";

import type { ResolvedDeployment } from "@/api.js";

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
	s3: {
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
	modules: Record<string, { js?: string; cjs?: string }>;
	env: Record<string, unknown>;
	globalOutbound: null;
}

interface Worker {
	getEntrypoint: () => {
		fetch: (request: Request) => Promise<Response>;
	};
}

function isS3Configured(env: S3EnvBindings): boolean {
	return !!(env.S3_BUCKET && env.S3_ACCESS_KEY_ID && env.S3_SECRET_ACCESS_KEY);
}

interface S3Service {
	fetch: (url: string | Request, init?: RequestInit) => Promise<Response>;
}

function createS3Client(
	envBindings: S3EnvBindings,
	s3Service?: S3Service,
): S3mini {
	console.log("createS3Client", envBindings, s3Service);
	const endpoint = envBindings.S3_ENDPOINT
		? `http://${envBindings.S3_ENDPOINT}/${envBindings.S3_BUCKET}`
		: `https://${envBindings.S3_BUCKET}.s3.${envBindings.S3_REGION || "us-east-1"}.amazonaws.com`;
	console.log("endpoint", endpoint);

	// Create a custom fetch function that uses the s3 service binding
	const customFetch = s3Service
		? async (url: RequestInfo | URL, init?: RequestInit) => {
				console.log("inner url", url);
				// Extract path from URL and construct request for s3 service
				const urlObj =
					typeof url === "string" ? new URL(url) : new URL(url as any);
				const path = urlObj.pathname + urlObj.search;
				return await s3Service.fetch(`http://s3${path}`, init);
			}
		: undefined;

	console.log("envBindings", envBindings);

	return new S3mini({
		accessKeyId: envBindings.S3_ACCESS_KEY_ID!,
		secretAccessKey: envBindings.S3_SECRET_ACCESS_KEY!,
		endpoint,
		region: envBindings.S3_REGION || "us-east-1",
		fetch: customFetch,
	});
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
	} catch (_error) {
		return null;
	}
}

// noinspection JSUnusedGlobalSymbols
export default {
	async fetch(event: Request, env: Env, _ctx: unknown): Promise<Response> {
		const url = new URL(event.url);
		const pathname = url.pathname;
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
			logger.error("Failed to resolve deployment", {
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

			if (isS3Configured(env)) {
				const s3Client = createS3Client(env, env.s3);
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

				if (isS3Configured(env)) {
					const s3Client = createS3Client(env, env.s3);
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

		if (pathname.startsWith("/_next/") || hasExtension) {
			let content: ArrayBuffer | null = null;

			if (isS3Configured(env)) {
				const s3Client = createS3Client(env, env.s3);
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

		let worker = env.loader.get(id, async () => {
			const modules = await loadModulesFromFiles(env.files, fsDir, env);

			modules["entrypoint.js"] = {
				js: `
					import { createRequire } from "module";
					globalThis.require = createRequire(process.cwd());
					import worker from '${fsDir}worker.js';
					export default {
						fetch: worker.fetch,
					}`,
			};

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
				mainModule: "entrypoint.js",

				modules,

				env: environmentVariables || {},

				globalOutbound: null,

				tails: [env.tail],
			};
		});

		let defaultEntrypoint = worker.getEntrypoint();
		return await defaultEntrypoint.fetch(event);
	},
};

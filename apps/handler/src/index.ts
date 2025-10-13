import { loadModulesFromFiles, MIME_TYPES } from "@/load.js";

import { logger } from "@ploy/logger/workerd";

interface Env {
	files: {
		fetch: (url: string, init?: RequestInit) => Promise<Response>;
	};
	loader: {
		get: (id: string, factory: () => Promise<WorkerConfig>) => Worker;
	};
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

// noinspection JSUnusedGlobalSymbols
export default {
	async fetch(event: Request, env: Env, _ctx: unknown): Promise<Response> {
		const url = new URL(event.url);
		const pathname = url.pathname;
		const hostname = url.host;

		logger.info("request", { url: url.toString() });

		if (hostname.startsWith("10.")) {
			if (pathname === "/") {
				logger.info("root request, returning OK");
				return new Response("OK");
			}
			logger.warn("unknown request, returning 404");
			return new Response("Not Found", { status: 404 });
		}

		logger.info("routing...");

		const apiUrl = process.env.API_URL || "http://localhost:4002";
		const fsBaseDir = process.env.FS_DIR || "/tmp/ploy/fs";
		const fullUrl = `https://${hostname}`;
		let resolveResponse: Response;

		let resp: {
			projectId?: string;
			deploymentId?: string;
		} = {};

		try {
			resolveResponse = await fetch(
				`${apiUrl}/deployments/resolve?url=${encodeURIComponent(fullUrl)}`,
			);

			if (!resolveResponse.ok) {
				logger.warn("Deployment not found, returning 404", { url: fullUrl });
				return new Response("Deployment not found", { status: 404 });
			}
			resp = await resolveResponse.json();
		} catch (error) {
			logger.warn("Failed to resolve deployment, returning 500", {
				url: fullUrl,
				error,
			});
			return new Response(`Failed to resolve deployment: ${error}`, {
				status: 500,
			});
		}

		const { projectId, deploymentId } = resp;
		let id = `d-${projectId}-${deploymentId}`;
		const fsDir = `${fsBaseDir}/${projectId}/${deploymentId}/`;

		const hasExtension = pathname.includes(".") && !pathname.endsWith("/");

		if (env.files && (pathname.startsWith("/_next/") || hasExtension)) {
			logger.info("routing to files", { pathname });
			const content = await env.files.fetch(
				"http://dummy" + fsDir + "assets" + pathname,
				{
					method: event.method,
				},
			);

			if (content.ok) {
				const ext = pathname.substring(pathname.lastIndexOf("."));
				const contentType = MIME_TYPES[ext] || "application/octet-stream";

				const headers = new Headers(content.headers);
				headers.set("Content-Type", contentType);

				logger.debug("Returning file content", { contentType });

				return new Response(content.body, {
					status: content.status,
					headers,
				});
			}
		}

		let worker = env.loader.get(id, async () => {
			logger.info("fetching worker", { id });
			const modules = await loadModulesFromFiles(
				env.files,
				fsDir,
				// "sites/",
			);

			logger.info("Total modules loaded", {
				count: Object.keys(modules).length,
			});
			logger.debug("Module paths", { paths: Object.keys(modules) });

			modules["entrypoint.js"] = {
				js: `
					import { createRequire as topLevelCreateRequire } from "module";
					globalThis.require = topLevelCreateRequire("/Users/steebchen/projects/ploy/ploy");
					const originalConsoleLog = console.log;
					console.log = (...args) => { originalConsoleLog({__log_source:"${projectId}",...args}); };
					import worker from '.${fsDir}worker.js';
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
					"experimental",
				],

				allowExperimental: true,
				mainModule: "entrypoint.js",

				modules,

				env: {
					SOME_ENV_VAR: 123,
				},

				globalOutbound: null,
			};
		});

		logger.info("routing to worker", { pathname });
		let defaultEntrypoint = worker.getEntrypoint();
		return await defaultEntrypoint.fetch(event);
	},
};

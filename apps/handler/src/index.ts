import { resolveDeployment } from "@/api.js";
import { loadModulesFromFiles, MIME_TYPES } from "@/load.js";

import { logger } from "@ploy/logger/workerd";

import type { ResolvedDeployment } from "@/api.js";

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
	log?: {
		fetch: (url: string | Request, init?: RequestInit) => Promise<Response>;
	};
}

interface WorkerConfig {
	compatibilityDate: string;
	compatibilityFlags: string[];
	mainModule: string;
	modules: Record<string, { js?: string; cjs?: string }>;
	env: Record<string, unknown>;
	globalOutbound: null;
	bindings?: { name: string; service: { name: string } }[];
	tails?: { name: string }[];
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
		const host = url.host;

		if (
			host.startsWith("10.") ||
			host.startsWith("localhost") ||
			host.startsWith("127.")
		) {
			if (pathname === "/") {
				return new Response("OK");
			}
			return new Response("Not Found", { status: 404 });
		}

		let deployment: ResolvedDeployment | null;
		try {
			deployment = await resolveDeployment(host, env.internal);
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

		const { projectId, deploymentId } = deployment;
		let id = `d-${projectId}-${deploymentId}`;
		const fsDir = `sites/${projectId}/${deploymentId}/`;

		const hasExtension = pathname.includes(".") && !pathname.endsWith("/");

		if (env.files && (pathname.startsWith("/_next/") || hasExtension)) {
			const content = await env.files.fetch(
				"http://dummy/" + fsDir + "assets" + pathname,
				{
					method: event.method,
				},
			);

			if (content.ok) {
				const ext = pathname.substring(pathname.lastIndexOf("."));
				const contentType = MIME_TYPES[ext] || "application/octet-stream";

				const headers = new Headers(content.headers);
				headers.set("Content-Type", contentType);

				return new Response(content.body, {
					status: content.status,
					headers,
				});
			}
		}

		let worker = env.loader.get(id, async () => {
			const modules = await loadModulesFromFiles(env.files, fsDir);

			modules["entrypoint.js"] = {
				js: `
					import { createRequire as topLevelCreateRequire } from "module";
					globalThis.require = topLevelCreateRequire("/Users/steebchen/projects/ploy/ploy");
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
					"experimental",
				],

				allowExperimental: true,
				mainModule: "entrypoint.js",

				modules,

				env: {
					SOME_ENV_VAR: 123,
					log: env.log,
				},

				globalOutbound: null,
				tails: [{ name: "log" }],
			};
		});

		let defaultEntrypoint = worker.getEntrypoint();
		return await defaultEntrypoint.fetch(event);
	},
};

import { loadModulesFromFiles, MIME_TYPES } from "@/load.js";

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

		console.log("request: ", url);

		if (hostname.startsWith("http://10.")) {
			if (pathname === "/") {
				console.log("root request, returning OK");
				return new Response("OK");
			}
			console.log("unknown request, returning 404");
			return new Response("Not Found", { status: 404 });
		}

		console.log("routing...");

		const apiUrl = process.env.API_URL || "http://localhost:4002";
		const fsBaseDir = process.env.FS_DIR || "/tmp/ploy/fs";
		const fullUrl = `https://${hostname}`;
		const resolveResponse = await fetch(
			`${apiUrl}/deployments/resolve?url=${encodeURIComponent(fullUrl)}`,
		);

		if (!resolveResponse.ok) {
			console.log(`Deployment not found for ${fullUrl}, returning 404`);
			return new Response("Deployment not found", { status: 404 });
		}

		const { projectId, deploymentId } = (await resolveResponse.json()) as {
			projectId: string;
			deploymentId: string;
		};

		const version = "latest";
		let id = `d-${projectId}-${deploymentId}-${version}`;
		const fsDir = `${fsBaseDir}/${projectId}/${deploymentId}/`;

		const hasExtension = pathname.includes(".") && !pathname.endsWith("/");

		if (env.files && (pathname.startsWith("/_next/") || hasExtension)) {
			console.log(pathname, "routing to files");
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

				console.log("Returning file content", contentType);

				return new Response(content.body, {
					status: content.status,
					headers,
				});
			}
		}

		let worker = env.loader.get(id, async () => {
			console.log("fetching worker", id);
			const modules = await loadModulesFromFiles(
				env.files,
				fsDir,
				// "sites/",
			);

			console.log("Total modules loaded:", Object.keys(modules).length);
			console.log("Module paths:", Object.keys(modules));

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

		console.log(pathname, "routing to worker");
		let defaultEntrypoint = worker.getEntrypoint();
		return await defaultEntrypoint.fetch(event);
	},
};

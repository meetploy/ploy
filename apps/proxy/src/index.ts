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
		console.log("request: ", event.url);

		const url = new URL(event.url);
		const pathname = url.pathname;
		const hostname = url.host;

		const hasExtension = pathname.includes(".") && !pathname.endsWith("/");

		if (env.files && (pathname.startsWith("/_next/") || hasExtension)) {
			console.log(pathname, "routing to files");
			const dir = `/${hostname}/assets`;
			const content = await env.files.fetch("http://dummy" + dir + pathname, {
				method: event.method,
			});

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

		const version = "latest"; // todo get from db
		let id = `d-${hostname}-${version}`;

		let worker = env.loader.get(id, async () => {
			const modules = await loadModulesFromFiles(
				env.files,
				`/${hostname}/`,
				"fs/",
			);

			console.log("Total modules loaded:", Object.keys(modules).length);
			console.log("Module paths:", Object.keys(modules));

			modules["entrypoint.js"] = {
				js: `
					import { createRequire as topLevelCreateRequire } from "module";
					globalThis.require = topLevelCreateRequire("/Users/steebchen/projects/doku/doku");
					const originalConsoleLog = console.log;
					console.log = (...args) => { originalConsoleLog({__log_source:"${hostname}",...args}); };
					import worker from './fs/${hostname}/worker.js';
					export default {
						fetch: worker.fetch,
					}`,
			};

			return {
				compatibilityDate: "2025-06-01",
				compatibilityFlags: [
					"nodejs_compat",
					"nodejs_als",
					"enable_nodejs_http_modules",
					"enable_nodejs_fs_module",
					"enable_nodejs_vm_module",
					"enable_nodejs_process_v2",
				],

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

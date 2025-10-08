import { createRequire as topLevelCreateRequire } from "module";

globalThis.require = topLevelCreateRequire("/Users/steebchen/projects/doku/doku");

process ??= {};
process.env ??= {};
process.versions ??= {};

const MIME_TYPES = {
	".js": "application/javascript",
	".mjs": "application/javascript",
	".css": "text/css",
	".json": "application/json",
	".svg": "image/svg+xml",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".woff": "font/woff",
	".woff2": "font/woff2",
	".ttf": "font/ttf",
	".otf": "font/otf",
	".ico": "image/x-icon",
	".txt": "text/plain",
	".html": "text/html",
};

const ctx = {
	async waitUntil(promise) {
		return await promise;
	},
	passThroughOnException() {
		console.log("passThroughOnException");
	},
};

async function loadModulesFromFiles(filesBinding, basePath = "") {
	const modules = {};

	async function walkDirectory(dirPath) {
		console.log("Fetching directory:", dirPath);
		const response = await filesBinding.fetch("http://dummy/" + dirPath);

		console.log("Response status:", response.status, "ok:", response.ok);

		if (!response.ok) {
			return;
		}

		const entries = await response.json();
		console.log("Found entries:", entries.length);
		console.log("All entries:", entries.map(e => e.name).join(", "));

		for (const entry of entries) {
			console.log("Entry:", entry.name, "Type:", entry.type);

			if (entry.name === "assets") {
				console.log("Skipping assets directory");
				continue;
			}

			const fullPath = dirPath ? `${dirPath}${entry.name}` : entry.name;

			if (entry.type === "directory") {
				await walkDirectory(fullPath + "/");
			} else if (entry.type === "file") {
				console.log("Fetching file:", fullPath);
				const fileResponse = await filesBinding.fetch("http://dummy/" + fullPath);
				if (fileResponse.ok) {
					const content = await fileResponse.text();
					console.log("Got file content, length:", content.length);

					if (fullPath.endsWith(".cjs")) {
						modules[fullPath] = { cjs: content };
					} else if (fullPath.endsWith(".js") || fullPath.endsWith(".mjs")) {
						modules[fullPath] = { js: content };
					}
				}
			}
		}
	}

	await walkDirectory(basePath);
	return modules;
}

export default {
	async fetch(event, env, ctx) {
		let id = "foo";

		let worker = env.loader.get(id, async () => {
			const modules = await loadModulesFromFiles(env.files);

			console.log("Total modules loaded:", Object.keys(modules).length);
			console.log("Module paths:", Object.keys(modules));
			console.log('worker::', modules['worker.js']);

			modules["entrypoint.js"] = {
				js: `
					import { createRequire as topLevelCreateRequire } from "module";
					globalThis.require = topLevelCreateRequire("/Users/steebchen/projects/doku/doku");
					import worker from './worker.js'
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

// Now you can get the Worker's entrypoint and send requests to it.
		let defaultEntrypoint = worker.getEntrypoint();
		return await defaultEntrypoint.fetch("http://example.com");

		// const worker = await import("./worker.js");
		// const url = new URL(event.url);
		// const pathname = url.pathname;
		//
		// const hasExtension = pathname.includes(".") && !pathname.endsWith("/");
		//
		// if (env.files && (pathname.startsWith("/_next/") || hasExtension)) {
		// 	console.log(pathname, "routing to files");
		// 	const content = await env.files.fetch("http://dummy" + pathname, {
		// 		method: event.method,
		// 	});
		//
		// 	if (content.ok) {
		// 		const ext = pathname.substring(pathname.lastIndexOf("."));
		// 		const contentType = MIME_TYPES[ext] || "application/octet-stream";
		//
		// 		const headers = new Headers(content.headers);
		// 		headers.set("Content-Type", contentType);
		//
		// 		return new Response(content.body, {
		// 			status: content.status,
		// 			headers,
		// 		});
		// 	}
		// }
		//
		// console.log(pathname, "routing to worker");
		// return worker.default.fetch(event, env, ctx);
	},
};

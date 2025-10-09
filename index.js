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

async function loadModulesFromFiles(filesBinding, basePath = "", modulePrefix = "") {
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

			if (entry.name === "assets" || entry.name === "node_modules") {
				console.log("Skipping assets or node_modules directory");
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

					let modulePath = fullPath.startsWith("/") ? fullPath.substring(1) : fullPath;
					if (modulePrefix) {
						modulePath = modulePrefix + modulePath;
					}

					if (fullPath.endsWith(".cjs")) {
						modules[modulePath] = { cjs: content };
					} else if (fullPath.endsWith(".js") || fullPath.endsWith(".mjs")) {
						modules[modulePath] = { js: content };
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
		const url = new URL(event.url);
		const pathname = url.pathname;
		const hostname = url.host;

		const hasExtension = pathname.includes(".") && !pathname.endsWith("/");

		if (env.files && (pathname.startsWith("/_next/") || hasExtension)) {
			console.log(pathname, "routing to files");
			const dir = `/${hostname}/assets`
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

		const version = "latest" // todo get from db
		let id = `d-${hostname}-${version}`;

		let worker = env.loader.get(id, async () => {
			const modules = await loadModulesFromFiles(env.files, `/${hostname}/`, "fs/");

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

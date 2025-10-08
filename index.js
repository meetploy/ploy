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
		const response = await filesBinding.fetch("http://dummy/" + dirPath);

		if (!response.ok) {
			return;
		}

		const html = await response.text();
		const linkMatches = html.matchAll(/<a href="([^"]+)">([^<]+)<\/a>/g);

		for (const match of linkMatches) {
			const href = match[1];
			const name = match[2];

			if (name === "../" || name === "./") {
				continue;
			}

			const fullPath = dirPath ? `${dirPath}${name}` : name;

			if (name.endsWith("/")) {
				const dirName = name.slice(0, -1);
				if (dirName !== "assets") {
					await walkDirectory(fullPath);
				}
			} else {
				const fileResponse = await filesBinding.fetch("http://dummy/" + fullPath);
				if (fileResponse.ok) {
					const content = await fileResponse.text();
					modules[fullPath] = content;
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

			console.log('modules', modules);

			return {
				compatibilityDate: "2025-06-01",

				mainModule: "worker.js",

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

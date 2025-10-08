import worker from "./worker.js";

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

export default {
	async fetch(event, env, ctx) {
		// const worker = await import("./worker.js");
		const url = new URL(event.url);
		const pathname = url.pathname;

		const hasExtension = pathname.includes(".") && !pathname.endsWith("/");

		if (env.files && (pathname.startsWith("/_next/") || hasExtension)) {
			console.log(pathname, "routing to files");
			const content = await env.files.fetch("http://dummy" + pathname, {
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

		console.log(pathname, "routing to worker");
		return worker.fetch(event, env, ctx);
	},
};

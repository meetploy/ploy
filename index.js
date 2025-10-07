import worker from "./worker.js";

import { createRequire as topLevelCreateRequire } from "module";

globalThis.require = topLevelCreateRequire("/Users/steebchen/projects/doku/doku");

process ??= {};
process.env ??= {};
process.versions ??= {};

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
		const url = new URL(event.url);
		const pathname = url.pathname;

		if (pathname.startsWith("/_next/")) {
			if (env.files) {
				console.log(pathname, "routing to files");
				const content = await env.files.fetch("http://dummy" + pathname, {
					method: event.method,
				});

				if (content.ok) {
					return content;
				}
			}
		}

		console.log(pathname, "routing to worker");
		return worker.fetch(event, env, ctx);
	},
};

import worker from "./worker.js";

import { createRequire as topLevelCreateRequire } from 'module';
globalThis.require = topLevelCreateRequire("/Users/steebchen/projects/doku/doku");

console.log('process', process);

process ??= {};
process.env ??= {};
process.versions ??= {};

const ctx = {
	async waitUntil(promise) {
		console.log('waitUntil', promise);
		return await promise;
	},
	passThroughOnException() {
		console.log('passThroughOnException');
	},
};

export default {
	async fetch(event) {
		console.log('worker', worker);
		// const obj = await import("./a.js");
		console.log('hi from index.js');
		// const obj = await import("worker.js");
		return worker.fetch(event, {}, ctx);
	},
};

import { describe, expect, it } from "vitest";

import {
	decodeModulePack,
	encodeModulePack,
	isWorkerJavaScriptModulePath,
} from "./module-pack.js";

describe("module pack", () => {
	it("round trips text and binary modules", () => {
		const encoded = encodeModulePack({
			entrypoint: "server/index.js",
			handlers: "handlers.js",
			modules: [
				{
					path: "server/index.js",
					type: "js",
					content: new TextEncoder().encode("export default {};"),
				},
				{
					path: "handlers.js",
					type: "js",
					content: new TextEncoder().encode("export const queue = {};"),
				},
				{
					path: "server/module.wasm",
					type: "data",
					content: new Uint8Array([0, 97, 115, 109]),
				},
			],
		});

		const decoded = decodeModulePack(encoded);

		expect(decoded.entrypoint).toBe("server/index.js");
		expect(decoded.handlers).toBe("handlers.js");
		expect(
			decoded.modules.map((module) => ({
				path: module.path,
				type: module.type,
				content: Array.from(module.content),
			})),
		).toEqual([
			{
				path: "server/index.js",
				type: "js",
				content: Array.from(new TextEncoder().encode("export default {};")),
			},
			{
				path: "handlers.js",
				type: "js",
				content: Array.from(
					new TextEncoder().encode("export const queue = {};"),
				),
			},
			{
				path: "server/module.wasm",
				type: "data",
				content: [0, 97, 115, 109],
			},
		]);
	});

	it("rejects a truncated index", () => {
		const encoded = encodeModulePack({
			entrypoint: "index.js",
			modules: [
				{
					path: "index.js",
					type: "js",
					content: new Uint8Array(),
				},
			],
		});

		expect(() => decodeModulePack(encoded.subarray(0, 12))).toThrow(
			"Module pack index is truncated",
		);
	});
});

describe("isWorkerJavaScriptModulePath", () => {
	it("keeps nested workers scoped to their module directory", () => {
		expect(
			isWorkerJavaScriptModulePath({
				path: "server/chunk.js",
				entrypointPath: "server/index.js",
				handlersPath: "handlers.js",
				mainModule: "server/index.js",
			}),
		).toBe(true);
		expect(
			isWorkerJavaScriptModulePath({
				path: "assets/client.js",
				entrypointPath: "server/index.js",
				handlersPath: "handlers.js",
				mainModule: "server/index.js",
			}),
		).toBe(false);
	});

	it("keeps root worker asset chunks", () => {
		expect(
			isWorkerJavaScriptModulePath({
				path: "assets/runtime.js",
				entrypointPath: "index.js",
				handlersPath: "handlers.js",
				mainModule: "index.js",
			}),
		).toBe(true);
	});
});

import { describe, expect, it } from "vitest";

import {
	decodeModulePack,
	dynamicWorkerBinaryModuleKeys,
	dynamicWorkerModuleCodeBytes,
	encodeModulePack,
	isWorkerJavaScriptModulePath,
	manifestMainModule,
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

describe("dynamicWorkerModuleCodeBytes", () => {
	it("counts wasm once per registered key and other data once", () => {
		expect(dynamicWorkerBinaryModuleKeys("server/resvg.wasm")).toEqual([
			"server/resvg.wasm",
			"server/resvg.wasm?module",
		]);
		expect(
			dynamicWorkerModuleCodeBytes({
				path: "server/resvg.wasm",
				type: "data",
				content: new Uint8Array(1000),
			}),
		).toBe(2000);
		expect(
			dynamicWorkerModuleCodeBytes({
				path: "font.ttf.bin",
				type: "data",
				content: new Uint8Array(1000),
			}),
		).toBe(1000);
	});

	it("counts JS as the UTF-8 encoding of its decoded source", () => {
		const encoder = new TextEncoder();
		expect(
			dynamicWorkerModuleCodeBytes({
				path: "index.js",
				type: "js",
				content: encoder.encode("export const s = 'ü';"),
			}),
		).toBe(22);
		// Each invalid byte decodes to U+FFFD, three bytes in UTF-8.
		expect(
			dynamicWorkerModuleCodeBytes({
				path: "chunk.cjs",
				type: "cjs",
				content: new Uint8Array([0x61, 0xff, 0xfe]),
			}),
		).toBe(7);
	});
});

describe("manifestMainModule", () => {
	it.each([
		["index.js", "index.js"],
		["./index.js", "index.js"],
		["server/index.js", "server/index.js"],
		["server/..name.js", "server/..name.js"],
	])("reads %s", (mainModule, path) => {
		expect(manifestMainModule(mainModule)).toBe(path);
	});

	it.each([
		"../index.js",
		"./../index.js",
		"server/../index.js",
		"server/./index.js",
		"..",
		"./",
		"",
		undefined,
		1,
	])("ignores %s", (mainModule) => {
		expect(manifestMainModule(mainModule)).toBeUndefined();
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

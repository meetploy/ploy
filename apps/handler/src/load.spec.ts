import { gzipSync } from "node:zlib";

import { beforeEach, describe, expect, it, vi } from "vitest";

import { encodeModulePack, MODULE_PACK_OBJECT_NAME } from "@meetploy/shared";

import {
	assetObjectKey,
	hasDotSegment,
	isPrivateNextJsCachePath,
	isWorkerModuleKey,
	loadModulesFromFiles,
} from "./load.js";

const s3Mocks = vi.hoisted(() => ({
	getObject: vi.fn(),
	getObjectResponse: vi.fn(),
	listObjects: vi.fn(),
}));

vi.mock("@steebchen/s3mini", () => ({
	S3mini: class {
		public getObject = s3Mocks.getObject;
		public getObjectResponse = s3Mocks.getObjectResponse;
		public listObjects = s3Mocks.listObjects;
	},
}));

beforeEach(() => {
	vi.clearAllMocks();
});

describe("hasDotSegment", () => {
	it.each([
		"sites/p/d/assets/x/../../worker.js",
		"sites/p/d/assets/./a.png",
		"sites/p/d/assets/..",
		"../other/assets/a.png",
	])("flags keys that resolve outside their prefix: %s", (key) => {
		expect(hasDotSegment(key)).toBe(true);
	});

	it.each([
		"sites/p/d/assets/.well-known/security.txt",
		"sites/p/d/assets/file..name.js",
		"sites/p/d/assets/.hidden",
		"sites/p/d/assets/...",
		"sites/p/d/assets//a.png",
	])("allows dots inside segment names: %s", (key) => {
		expect(hasDotSegment(key)).toBe(false);
	});
});

describe("isPrivateNextJsCachePath", () => {
	it.each([
		"/cdn-cgi/_next_cache",
		"/cdn-cgi/_next_cache/build-id/index.cache",
		"/cdn-cgi/_next_cache/__fetch/build-id/fetch-key",
		"/cdn-cgi/%5Fnext_cache/build-id/index.cache",
		"/cdn-cgi%2F_next_cache/build-id/index.cache",
		"//cdn-cgi//_next_cache/build-id/index.cache",
	])("blocks public access to raw prerender and fetch payloads: %s", (path) => {
		expect(isPrivateNextJsCachePath(path)).toBe(true);
	});
	it.each([
		"/",
		"/_next/static/app.js",
		"/cdn-cgi/_next_cacheable",
		"/cdn-cgi/image/logo.png",
		"/invalid%",
	])("does not reserve unrelated paths: %s", (path) => {
		expect(isPrivateNextJsCachePath(path)).toBe(false);
	});
});

describe("isWorkerModuleKey", () => {
	it("excludes uploaded static asset bundles", () => {
		expect(
			isWorkerModuleKey({
				prefix: "sites/project/deployment/",
				key: "sites/project/deployment/assets/index-abc123.js",
				workerKey: "sites/project/deployment/vite_ssg/index.js",
				handlersKey: "sites/project/deployment/handlers.js",
				mainModule: "vite_ssg/index.js",
			}),
		).toBe(false);
	});

	it("only loads chunks from the worker module directory when mainModule is nested", () => {
		expect(
			isWorkerModuleKey({
				prefix: "sites/project/deployment/",
				key: "sites/project/deployment/vite_ssg/chunks/server-abc123.js",
				workerKey: "sites/project/deployment/vite_ssg/index.js",
				handlersKey: "sites/project/deployment/handlers.js",
				mainModule: "vite_ssg/index.js",
			}),
		).toBe(true);
		expect(
			isWorkerModuleKey({
				prefix: "sites/project/deployment/",
				key: "sites/project/deployment/client/chunks/client-abc123.js",
				workerKey: "sites/project/deployment/vite_ssg/index.js",
				handlersKey: "sites/project/deployment/handlers.js",
				mainModule: "vite_ssg/index.js",
			}),
		).toBe(false);
	});

	it("still allows root-level worker chunks when the main module is at the prefix root", () => {
		expect(
			isWorkerModuleKey({
				prefix: "sites/project/deployment/",
				key: "sites/project/deployment/chunk-abc123.js",
				workerKey: "sites/project/deployment/index.js",
				handlersKey: "sites/project/deployment/handlers.js",
				mainModule: "index.js",
			}),
		).toBe(true);
	});

	it("allows root-level assets chunks when the worker main module is at the prefix root", () => {
		expect(
			isWorkerModuleKey({
				prefix: "sites/project/deployment/",
				key: "sites/project/deployment/assets/jsx-runtime-abc123.js",
				workerKey: "sites/project/deployment/index.js",
				handlersKey: "sites/project/deployment/handlers.js",
				mainModule: "index.js",
			}),
		).toBe(true);
	});
});

describe("loadModulesFromFiles", () => {
	it.each([
		["server/index.js", "server/index.js"],
		["./server/index.js", "server/index.js"],
		["../deployment/server/index.js", "index.js"],
		["../../project/deployment/server/index.js", "index.js"],
	])("for the entrypoint %s loads %s", async (mainModule, loaded) => {
		const prefix = "sites/project/deployment/";
		s3Mocks.getObjectResponse.mockResolvedValue(null);
		s3Mocks.listObjects.mockResolvedValue([]);
		s3Mocks.getObject.mockImplementation(async (key: string) => {
			const path = new URL(key, "http://storage/").pathname.slice(1);
			return [`${prefix}index.js`, `${prefix}server/index.js`].includes(path)
				? path
				: null;
		});

		const result = await loadModulesFromFiles(
			prefix,
			{
				S3_BUCKET: "ploy",
				S3_REGION: "us-east-1",
				S3_ACCESS_KEY_ID: "access-key",
				S3_SECRET_ACCESS_KEY: "secret-key",
			},
			{ version: 1, mainModule },
		);

		expect(result.modules).toEqual({
			[`${prefix}${loaded}`]: { js: `${prefix}${loaded}` },
		});
	});

	it("loads only listed modules within the deployment", async () => {
		const prefix = "sites/project/deployment/";
		const own = [`${prefix}index.js`, `${prefix}chunk.js`, `${prefix}a.wasm`];
		s3Mocks.getObject.mockImplementation(async (key: string) =>
			key === `${prefix}handlers.js` ? null : key,
		);
		s3Mocks.getObjectResponse.mockImplementation(async (key: string) =>
			key.endsWith(".wasm") ? new Response(key) : null,
		);
		s3Mocks.listObjects.mockResolvedValue(
			[
				...own,
				`${prefix}assets/../../other/index.js`,
				`${prefix}assets/../../other/a.wasm`,
				`${prefix}assets/./b.bin`,
			].map((Key) => ({ Key })),
		);

		await loadModulesFromFiles(
			prefix,
			{
				S3_BUCKET: "ploy",
				S3_REGION: "us-east-1",
				S3_ACCESS_KEY_ID: "access-key",
				S3_SECRET_ACCESS_KEY: "secret-key",
			},
			{ version: 1, mainModule: "index.js" },
		);

		const read = [s3Mocks.getObject, s3Mocks.getObjectResponse].flatMap(
			({ mock }) => mock.calls.map(([key]) => key as string),
		);
		expect(read).toEqual(expect.arrayContaining(own));
		expect(read.filter((key) => hasDotSegment(key))).toEqual([]);
	});

	it("loads a compressed module pack with one storage request", async () => {
		const prefix = "sites/project/deployment/";
		const packedContent = encodeModulePack({
			entrypoint: "server/index.js",
			handlers: "handlers.js",
			modules: [
				{
					path: "server/index.js",
					type: "js",
					content: new TextEncoder().encode("export default {};"),
				},
				{
					path: "server/chunk.cjs",
					type: "cjs",
					content: new TextEncoder().encode("module.exports = {};"),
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
				{
					path: "server/font.ttf.bin",
					type: "data",
					content: new Uint8Array([1, 2, 3]),
				},
			],
		});
		s3Mocks.getObjectResponse.mockResolvedValue(
			new Response(new Uint8Array(gzipSync(packedContent))),
		);

		const result = await loadModulesFromFiles(
			prefix,
			{
				S3_BUCKET: "ploy",
				S3_REGION: "us-east-1",
				S3_ACCESS_KEY_ID: "access-key",
				S3_SECRET_ACCESS_KEY: "secret-key",
			},
			{ version: 1, modulePack: MODULE_PACK_OBJECT_NAME },
		);

		expect(s3Mocks.getObjectResponse).toHaveBeenCalledOnce();
		expect(s3Mocks.getObjectResponse).toHaveBeenCalledWith(
			`${prefix}${MODULE_PACK_OBJECT_NAME}`,
		);
		expect(s3Mocks.getObject).not.toHaveBeenCalled();
		expect(s3Mocks.listObjects).not.toHaveBeenCalled();
		expect(result.entrypointKey).toBe(`${prefix}server/index.js`);
		expect(result.hasHandlers).toBe(true);
		expect(result.modules[`${prefix}server/index.js`]).toEqual({
			js: "export default {};",
		});
		expect(result.modules[`${prefix}server/chunk.cjs`]).toEqual({
			cjs: "module.exports = {};",
		});
		// Wasm loads as a compiled `wasm` module: a `data` module would hand the
		// worker raw bytes that workerd refuses to compile at runtime.
		const wasmModule = result.modules[`${prefix}server/module.wasm`];
		expect(wasmModule.data).toBeUndefined();
		expect(Array.from(new Uint8Array(wasmModule.wasm!))).toEqual([
			0, 97, 115, 109,
		]);
		expect(result.modules[`${prefix}server/module.wasm?module`]).toEqual(
			wasmModule,
		);
		expect(
			Array.from(
				new Uint8Array(result.modules[`${prefix}server/font.ttf.bin`].data!),
			),
		).toEqual([1, 2, 3]);
	});

	it("registers wasm objects as compiled modules without a module pack", async () => {
		const prefix = "sites/project/deployment/";
		s3Mocks.getObject.mockImplementation(async (key: string) => {
			if (key === `${prefix}worker.js`) {
				return "export default {};";
			}
			return null;
		});
		s3Mocks.getObjectResponse.mockImplementation(async (key: string) => {
			if (key === `${prefix}resvg.wasm`) {
				return new Response(new Uint8Array([0, 97, 115, 109]));
			}
			if (key === `${prefix}font.ttf.bin`) {
				return new Response(new Uint8Array([1, 2, 3]));
			}
			return null;
		});
		s3Mocks.listObjects.mockResolvedValue([
			{ Key: `${prefix}resvg.wasm` },
			{ Key: `${prefix}font.ttf.bin` },
		]);

		const result = await loadModulesFromFiles(prefix, {
			S3_BUCKET: "ploy",
			S3_REGION: "us-east-1",
			S3_ACCESS_KEY_ID: "access-key",
			S3_SECRET_ACCESS_KEY: "secret-key",
		});

		const wasmModule = result.modules[`${prefix}resvg.wasm`];
		expect(Object.keys(wasmModule)).toEqual(["wasm"]);
		expect(Array.from(new Uint8Array(wasmModule.wasm!))).toEqual([
			0, 97, 115, 109,
		]);
		expect(result.modules[`${prefix}resvg.wasm?module`]).toEqual(wasmModule);
		expect(Object.keys(result.modules[`${prefix}font.ttf.bin`])).toEqual([
			"data",
		]);
	});

	it("falls back to individual objects when the module pack is missing", async () => {
		const prefix = "sites/project/deployment/";
		s3Mocks.getObjectResponse.mockResolvedValue(null);
		s3Mocks.getObject.mockImplementation(async (key: string) => {
			if (key === `${prefix}worker.js`) {
				return "export default {};";
			}
			return null;
		});
		s3Mocks.listObjects.mockResolvedValue([]);

		const result = await loadModulesFromFiles(
			prefix,
			{
				S3_BUCKET: "ploy",
				S3_REGION: "us-east-1",
				S3_ACCESS_KEY_ID: "access-key",
				S3_SECRET_ACCESS_KEY: "secret-key",
			},
			{ version: 1, modulePack: MODULE_PACK_OBJECT_NAME },
		);

		expect(result.entrypointKey).toBe(`${prefix}worker.js`);
		expect(result.modules).toEqual({
			[`${prefix}worker.js`]: { js: "export default {};" },
		});
		expect(s3Mocks.listObjects).toHaveBeenCalledOnce();
	});

	it("downloads worker modules with bounded concurrency", async () => {
		const prefix = "sites/project/deployment/";
		const chunkKeys = Array.from(
			{ length: 12 },
			(_, index) => `${prefix}server/chunk-${String(index)}.js`,
		);
		let activeDownloads = 0;
		let maxActiveDownloads = 0;

		s3Mocks.getObject.mockImplementation(async (key: string) => {
			if (key === `${prefix}ploy-manifest.json`) {
				return JSON.stringify({ version: 1, mainModule: "server/index.js" });
			}
			if (key === `${prefix}server/index.js`) {
				return "export default {};";
			}
			if (key === `${prefix}handlers.js`) {
				return null;
			}

			activeDownloads += 1;
			maxActiveDownloads = Math.max(maxActiveDownloads, activeDownloads);
			await new Promise((resolve) => setTimeout(resolve, 5));
			activeDownloads -= 1;
			return `export const key = ${JSON.stringify(key)};`;
		});
		s3Mocks.listObjects.mockResolvedValue(chunkKeys.map((Key) => ({ Key })));

		const result = await loadModulesFromFiles(prefix, {
			S3_BUCKET: "ploy",
			S3_REGION: "us-east-1",
			S3_ACCESS_KEY_ID: "access-key",
			S3_SECRET_ACCESS_KEY: "secret-key",
		});

		expect(maxActiveDownloads).toBe(8);
		expect(Object.keys(result.modules)).toEqual([
			`${prefix}server/index.js`,
			...chunkKeys,
		]);
	});
});

describe("assetObjectKey", () => {
	const fsDir = "sites/project/deployment/";

	it("keeps ordinary asset paths under the deployment prefix", () => {
		expect(assetObjectKey(fsDir, "/_next/static/media/logo.png")).toBe(
			"sites/project/deployment/assets/_next/static/media/logo.png",
		);
		expect(assetObjectKey(fsDir, "/docs/")).toBe(
			"sites/project/deployment/assets/docs/",
		);
		expect(assetObjectKey(fsDir, "/a..b/file.v1..2.js")).toBe(
			"sites/project/deployment/assets/a..b/file.v1..2.js",
		);
	});

	it.each([
		"/../../../../sites/other/deployment/worker.js",
		"/images/../../worker.js",
		"/./worker.js",
		"/..",
		"/images\\..\\worker.js",
		"/image\u0000.png",
		"images/logo.png",
	])("rejects %j", (assetPath) => {
		expect(assetObjectKey(fsDir, assetPath)).toBeNull();
	});
});

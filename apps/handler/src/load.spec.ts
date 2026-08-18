import { beforeEach, describe, expect, it, vi } from "vitest";

import { isWorkerModuleKey, loadModulesFromFiles } from "./load.js";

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

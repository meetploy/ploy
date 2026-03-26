import { describe, expect, it } from "vitest";

import { isWorkerModuleKey } from "./load.js";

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

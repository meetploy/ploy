import { describe, expect, test } from "vitest";

import { getEntryBundleName } from "./build-worker.js";

describe("getEntryBundleName", () => {
	test("maps a conventional entrypoint to index.js", () => {
		expect(getEntryBundleName("src/index.ts")).toBe("index.js");
		expect(getEntryBundleName("index.ts")).toBe("index.js");
	});

	test("maps a non-index entrypoint to its own bundle name", () => {
		expect(getEntryBundleName("workers/app.ts")).toBe("app.js");
		expect(getEntryBundleName("worker/main.mts")).toBe("main.js");
	});

	test("keeps js entrypoints as-is", () => {
		expect(getEntryBundleName("dist/server.js")).toBe("server.js");
	});
});

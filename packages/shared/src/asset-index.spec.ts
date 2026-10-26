import { describe, expect, it } from "vitest";

import { parseAssetIndex } from "./asset-index.js";

describe("parseAssetIndex", () => {
	it("returns the indexed paths", () => {
		expect(
			parseAssetIndex(
				JSON.stringify({ version: 1, paths: ["/index.html", "/a/b.css"] }),
			),
		).toEqual(new Set(["/index.html", "/a/b.css"]));
	});

	it.each([
		["invalid JSON", "{"],
		["an unknown version", JSON.stringify({ version: 2, paths: [] })],
		["missing paths", JSON.stringify({ version: 1 })],
		["a relative path", JSON.stringify({ version: 1, paths: ["index.html"] })],
		["a non-string path", JSON.stringify({ version: 1, paths: [1] })],
	])("rejects %s", (_name, content) => {
		expect(parseAssetIndex(content)).toBeNull();
	});
});

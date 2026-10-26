import { describe, expect, it } from "vitest";

import {
	MAX_ASSET_INDEX_BYTES,
	MAX_ASSET_INDEX_PATHS,
	parseAssetIndex,
	serializeAssetIndex,
} from "./asset-index.js";

describe("asset index", () => {
	it("round-trips the indexed paths", () => {
		const content = serializeAssetIndex({
			version: 1,
			paths: ["/index.html", "/a/b.css"],
		});

		expect(parseAssetIndex(content!)).toEqual(
			new Set(["/index.html", "/a/b.css"]),
		);
	});

	it("refuses to serialize an index over the path or size limit", () => {
		const tooMany = Array.from(
			{ length: MAX_ASSET_INDEX_PATHS + 1 },
			(_, index) => `/${String(index)}`,
		);
		const tooLong = [`/${"a".repeat(MAX_ASSET_INDEX_BYTES)}`];

		expect(serializeAssetIndex({ version: 1, paths: tooMany })).toBeNull();
		expect(serializeAssetIndex({ version: 1, paths: tooLong })).toBeNull();
	});

	it.each([
		["invalid JSON", "{"],
		["an unknown version", JSON.stringify({ version: 2, paths: [] })],
		["missing paths", JSON.stringify({ version: 1 })],
		["a relative path", JSON.stringify({ version: 1, paths: ["index.html"] })],
		["a non-string path", JSON.stringify({ version: 1, paths: [1] })],
		[
			"too many paths",
			JSON.stringify({
				version: 1,
				paths: Array.from(
					{ length: MAX_ASSET_INDEX_PATHS + 1 },
					(_, index) => `/${String(index)}`,
				),
			}),
		],
		[
			"oversized content",
			JSON.stringify({
				version: 1,
				paths: [`/${"a".repeat(MAX_ASSET_INDEX_BYTES)}`],
			}),
		],
	])("rejects %s", (_name, content) => {
		expect(parseAssetIndex(content)).toBeNull();
	});
});

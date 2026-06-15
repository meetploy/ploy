import { describe, expect, test } from "vitest";

import { hasBindings, type PloyConfig } from "./ploy-config.js";

describe("hasBindings", () => {
	test("returns true for a cache-only config", () => {
		const config: PloyConfig = {
			kind: "worker",
			cache: { CACHE: "default" },
		};

		expect(hasBindings(config)).toBe(true);
	});

	test.each([
		["db", { db: { DB: "default" } }],
		["queue", { queue: { QUEUE: "default" } }],
		["cache", { cache: { CACHE: "default" } }],
		["state", { state: { STATE: "default" } }],
		["fs", { fs: { FILES: "default" } }],
	])("returns true when only %s is configured", (_label, partial) => {
		const config: PloyConfig = { kind: "worker", ...partial };

		expect(hasBindings(config)).toBe(true);
	});

	test("returns false for a config with no bindings", () => {
		const config: PloyConfig = { kind: "worker" };

		expect(hasBindings(config)).toBe(false);
	});
});

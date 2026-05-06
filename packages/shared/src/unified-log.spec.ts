import { describe, expect, it } from "vitest";

import { formatToUnifiedLog, normalizeLogMessage } from "./unified-log.js";

describe("formatToUnifiedLog", () => {
	it("returns empty object for no arguments", () => {
		expect(formatToUnifiedLog([])).toEqual({});
	});

	it("returns message for a single string", () => {
		expect(formatToUnifiedLog(["hello"])).toEqual({ message: "hello" });
	});

	it("returns payload for a single non-string", () => {
		expect(formatToUnifiedLog([{ a: 1 }])).toEqual({ payload: { a: 1 } });
	});

	it("flattens multiple string arguments into a single message", () => {
		expect(formatToUnifiedLog(["[models]", "loaded 194 entries"])).toEqual({
			message: "[models] loaded 194 entries",
		});
	});

	it("JSON-stringifies plain objects in multi-arg logs", () => {
		expect(formatToUnifiedLog(["got", { id: 1 }])).toEqual({
			message: 'got {"id":1}',
		});
	});

	it("renders Error stack in multi-arg logs", () => {
		const err = new Error("oops");
		const result = formatToUnifiedLog(["failed", err]);
		expect(result.message).toMatch(/^failed /);
		expect(result.message).toContain("Error: oops");
	});

	it("falls back to name+message when Error has no stack", () => {
		const err = new Error("oops");
		err.stack = undefined;
		expect(formatToUnifiedLog(["failed", err])).toEqual({
			message: "failed Error: oops",
		});
	});

	it("renders Map and Set instead of bare {}", () => {
		const map = new Map([["a", 1]]);
		const set = new Set([1, 2]);
		expect(formatToUnifiedLog(["map", map])).toEqual({
			message: "map [object Map]",
		});
		expect(formatToUnifiedLog(["set", set])).toEqual({
			message: "set [object Set]",
		});
	});

	it("renders null and undefined explicitly", () => {
		expect(formatToUnifiedLog(["a", null, undefined])).toEqual({
			message: "a null undefined",
		});
	});

	it("preserves {} for genuine empty plain objects", () => {
		expect(formatToUnifiedLog(["empty", {}])).toEqual({ message: "empty {}" });
	});

	it("falls back to String() for circular structures", () => {
		const circular: Record<string, unknown> = { a: 1 };
		circular.self = circular;
		const result = formatToUnifiedLog(["loop", circular]);
		expect(result.message).toMatch(/^loop /);
		// Should not throw and should produce something — exact format depends on
		// the runtime's String() output for the circular object.
		expect(result.message?.length).toBeGreaterThan("loop ".length);
	});

	it("stringifies non-string first argument in multi-arg logs", () => {
		expect(formatToUnifiedLog([{ id: 1 }, "after"])).toEqual({
			message: '{"id":1} after',
		});
	});
});

describe("normalizeLogMessage", () => {
	it("normalizes a raw array via formatToUnifiedLog", () => {
		expect(normalizeLogMessage(["a", "b"])).toEqual({ message: "a b" });
	});

	it("wraps a bare string", () => {
		expect(normalizeLogMessage("hello")).toEqual({ message: "hello" });
	});

	it("returns existing unified shape unchanged", () => {
		expect(normalizeLogMessage({ message: "x", payload: 1 })).toEqual({
			message: "x",
			payload: 1,
		});
	});
});

import { describe, expect, it } from "vitest";

import {
	formatToUnifiedLog,
	MAX_LOG_FIELD_CHARS,
	normalizeLogMessage,
	resolveMaxLogLineChars,
	truncateLogString,
	truncateUnifiedLogMessage,
} from "./unified-log.js";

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

describe("truncateUnifiedLogMessage", () => {
	it("leaves small messages untouched", () => {
		const message = { message: "hello", payload: { a: 1 } };
		expect(truncateUnifiedLogMessage(message)).toBe(message);
	});

	it("truncates oversized message strings", () => {
		const result = truncateUnifiedLogMessage({ message: "x".repeat(20) }, 10);
		expect(result.message).toBe("x".repeat(10) + "… [truncated]");
	});

	it("replaces oversized payloads with truncated JSON", () => {
		const result = truncateUnifiedLogMessage(
			{ payload: { data: "y".repeat(50) } },
			10,
		);
		expect(result.payload).toBe('{"data":"y' + "… [truncated]");
	});

	it("truncates oversized string payloads directly", () => {
		const result = truncateUnifiedLogMessage({ payload: "z".repeat(20) }, 10);
		expect(result.payload).toBe("z".repeat(10) + "… [truncated]");
	});

	it("uses MAX_LOG_FIELD_CHARS by default", () => {
		const result = truncateUnifiedLogMessage({
			message: "x".repeat(MAX_LOG_FIELD_CHARS + 1),
		});
		expect(result.message).toBe(
			"x".repeat(MAX_LOG_FIELD_CHARS) + "… [truncated]",
		);
	});

	it("leaves messages untouched when the limit is 0", () => {
		const message = { message: "x".repeat(20), payload: "y".repeat(20) };
		expect(truncateUnifiedLogMessage(message, 0)).toBe(message);
	});
});

describe("resolveMaxLogLineChars", () => {
	it.each([
		[undefined, MAX_LOG_FIELD_CHARS],
		["", MAX_LOG_FIELD_CHARS],
		["abc", MAX_LOG_FIELD_CHARS],
		["-1", MAX_LOG_FIELD_CHARS],
		["0", 0],
		["65536", 65536],
		["200.7", 200],
	])("resolves %j to %d", (raw, expected) => {
		expect(resolveMaxLogLineChars(raw)).toBe(expected);
	});
});

describe("truncateLogString", () => {
	it("leaves strings within the limit untouched", () => {
		expect(truncateLogString("hello", 5)).toBe("hello");
	});

	it("does not split a surrogate pair at the cut", () => {
		expect(truncateLogString("ab😀cd", 3)).toBe("ab… [truncated]");
	});
});

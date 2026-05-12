import { describe, expect, it } from "vitest";

import { prettyPrintEmbeddedJson } from "./json-aware-text";

describe("prettyPrintEmbeddedJson", () => {
	it("returns plain text unchanged", () => {
		expect(prettyPrintEmbeddedJson("hello world")).toBe("hello world");
	});

	it("pretty-prints a JSON object so escaped newlines become real newlines", () => {
		const input = '{"error":"line1\\nline2"}';
		const output = prettyPrintEmbeddedJson(input);
		expect(output).toContain('"error"');
		expect(output).toContain("line1\nline2");
		expect(output).not.toContain("\\n");
	});

	it("pretty-prints JSON embedded after a prose prefix", () => {
		const input = '[models] failed: {"a":1,"b":2}';
		const output = prettyPrintEmbeddedJson(input);
		expect(output.startsWith("[models] failed: ")).toBe(true);
		expect(output).toContain('"a": 1');
		expect(output).toContain('"b": 2');
	});

	it("unwraps the worker cron-trigger JSON envelope", () => {
		const inner = "Error: Failed query\nparams: \n    at D1PreparedQuery";
		const envelope = JSON.stringify({ success: false, error: inner });
		const output = prettyPrintEmbeddedJson(envelope);
		expect(output).toContain('"success": false');
		expect(output).toContain("at D1PreparedQuery");
		// Real newline inside the rendered string value.
		expect(output).toContain("Failed query\nparams:");
	});

	it("leaves invalid brace content alone", () => {
		const input = "see config {not json here";
		expect(prettyPrintEmbeddedJson(input)).toBe(input);
	});

	it("leaves empty literals as text", () => {
		expect(prettyPrintEmbeddedJson("got {}")).toBe("got {}");
		expect(prettyPrintEmbeddedJson("list []")).toBe("list []");
	});

	it("handles arrays", () => {
		const output = prettyPrintEmbeddedJson('result: [{"id":1},{"id":2}]');
		expect(output).toContain("result: ");
		expect(output).toContain('"id": 1');
		expect(output).toContain('"id": 2');
	});

	it("skips braces inside string values when scanning", () => {
		const input = '{"a":"value with } inside"}';
		const output = prettyPrintEmbeddedJson(input);
		expect(output).toContain('"value with } inside"');
	});

	it("returns very large input untouched", () => {
		const big = "x".repeat(300_000);
		expect(prettyPrintEmbeddedJson(big)).toBe(big);
	});
});

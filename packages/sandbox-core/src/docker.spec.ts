import { describe, expect, test } from "vitest";

import { shellQuote } from "./docker.js";

describe("shellQuote", () => {
	test("wraps plain values in single quotes", () => {
		expect(shellQuote("hello")).toBe("'hello'");
	});

	test("escapes embedded single quotes safely", () => {
		expect(shellQuote("it's")).toBe("'it'\\''s'");
	});

	test("leaves shell metacharacters inert", () => {
		expect(shellQuote("a; rm -rf /")).toBe("'a; rm -rf /'");
		expect(shellQuote("$(whoami)")).toBe("'$(whoami)'");
	});
});

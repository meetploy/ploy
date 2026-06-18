import { describe, expect, test } from "vitest";

import { isMutableTag, shellQuote } from "./docker.js";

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

describe("isMutableTag", () => {
	test("treats :latest and untagged images as mutable", () => {
		expect(isMutableTag("ploy-sandbox:latest")).toBe(true);
		expect(isMutableTag("ploy-sandbox")).toBe(true);
		expect(isMutableTag("ghcr.io/meetploy/ploy-sandbox-runtime")).toBe(true);
		expect(isMutableTag("ghcr.io/meetploy/ploy-sandbox-runtime:latest")).toBe(
			true,
		);
	});

	test("treats pinned tags and digests as immutable", () => {
		expect(isMutableTag("ploy-sandbox:1.2.3")).toBe(false);
		expect(isMutableTag("ghcr.io/meetploy/ploy-sandbox-runtime:v2")).toBe(
			false,
		);
		expect(isMutableTag("ploy-sandbox@sha256:abcdef")).toBe(false);
	});

	test("ignores a port in the registry host", () => {
		expect(isMutableTag("localhost:5000/ploy-sandbox")).toBe(true);
		expect(isMutableTag("localhost:5000/ploy-sandbox:latest")).toBe(true);
		expect(isMutableTag("localhost:5000/ploy-sandbox:1.0")).toBe(false);
	});
});

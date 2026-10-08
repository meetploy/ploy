import { describe, expect, test } from "vitest";

import { SANDBOX_OUTPUT_LIMIT, SandboxOutputBuffer } from "./output.js";

describe("sandbox output capture", () => {
	test("bounds retained and forwarded output while marking truncation", () => {
		const output = new SandboxOutputBuffer();
		expect(output.append("x".repeat(SANDBOX_OUTPUT_LIMIT))).toHaveLength(
			SANDBOX_OUTPUT_LIMIT,
		);
		expect(output.truncated).toBe(false);
		for (let i = 0; i < 100; i++) {
			expect(output.append("more output")).toBe("");
		}
		expect(output.toString()).toHaveLength(SANDBOX_OUTPUT_LIMIT);
		expect(output.truncated).toBe(true);
	});

	test("counts bytes and omits a partial UTF-8 character", () => {
		const output = new SandboxOutputBuffer();
		output.append("x".repeat(SANDBOX_OUTPUT_LIMIT - 1));
		expect(output.append("💻")).toBe("");
		expect(Buffer.byteLength(output.toString())).toBe(SANDBOX_OUTPUT_LIMIT - 1);
		expect(output.truncated).toBe(true);
	});
});

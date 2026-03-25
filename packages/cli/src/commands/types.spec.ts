import { describe, expect, it } from "vitest";

import { generateEnvType } from "./types-generator.js";

describe("generateEnvType", () => {
	it("includes the AI binding alongside the raw AI env vars", () => {
		const output = generateEnvType({
			ai: true,
		});

		expect(output).toContain("\t\tAI: Ai;");
		expect(output).toContain("\t\tPLOY_AI_URL: string;");
		expect(output).toContain("\t\tPLOY_AI_TOKEN: string;");
	});
});

import { describe, expect, it } from "vitest";

import { PROJECT_LIMITS } from "@/constants.js";

describe("project limits", () => {
	it("should have correct free plan limit", () => {
		expect(PROJECT_LIMITS.free).toBe(10);
	});

	it("should have correct pro plan limit", () => {
		expect(PROJECT_LIMITS.pro).toBe(200);
	});

	it("should use free plan as default when plan is null", () => {
		const plan = null;
		const effectivePlan = plan ?? "free";
		const limit = PROJECT_LIMITS[effectivePlan];

		expect(limit).toBe(10);
	});
});

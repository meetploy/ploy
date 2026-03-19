import { beforeEach, describe, expect, it, vi } from "vitest";

import { createAIToken, verifyAIToken } from "./ai-token.js";

describe("ai token", () => {
	beforeEach(() => {
		vi.useRealTimers();
	});

	it("round-trips a deployment-scoped token", async () => {
		const token = await createAIToken("project-1", "deployment-1");
		const payload = await verifyAIToken(token);

		expect(payload).toEqual({
			projectId: "project-1",
			deploymentId: "deployment-1",
			exp: expect.any(Number),
		});
	});

	it("supports project-scoped tokens without a deployment id", async () => {
		const token = await createAIToken("project-1");
		const payload = await verifyAIToken(token);

		expect(payload).toEqual({
			projectId: "project-1",
			exp: expect.any(Number),
		});
	});

	it("rejects expired tokens", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));

		const token = await createAIToken("project-1", undefined, 1000);
		vi.advanceTimersByTime(1001);

		await expect(verifyAIToken(token)).resolves.toBeNull();
	});
});

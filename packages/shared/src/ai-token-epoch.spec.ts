import { afterEach, describe, expect, it, vi } from "vitest";

import { aiTokenEpoch, createAIToken, verifyAIToken } from "./ai-token.js";

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllEnvs();
});
describe("AI worker credential epochs", () => {
	it("changes cached worker identity before the original one-hour credential expires without replaying requests", async () => {
		vi.stubEnv("NODE_ENV", "test");
		vi.useFakeTimers();
		vi.setSystemTime(0);
		const epoch = aiTokenEpoch();
		const token = await createAIToken("project", "deployment");
		vi.advanceTimersByTime(30 * 60 * 1000 - 1);
		expect(aiTokenEpoch()).toBe(epoch);
		expect(await verifyAIToken(token)).not.toBeNull();
		vi.advanceTimersByTime(1);
		expect(aiTokenEpoch()).toBe(epoch + 1);
		expect(await verifyAIToken(token)).not.toBeNull();
		const refreshed = await createAIToken("project", "deployment");
		vi.advanceTimersByTime(30 * 60 * 1000);
		expect(await verifyAIToken(token)).toBeNull();
		expect(await verifyAIToken(refreshed)).not.toBeNull();
	});
});

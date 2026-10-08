import { beforeEach, expect, it, vi } from "vitest";

import {
	acknowledgeAIUsage,
	AI_USAGE_STREAM,
	consumeAIUsage,
	publishAIUsage,
} from "./ai-usage.js";

import type { AIUsageEvent } from "@meetploy/shared";

const redis = vi.hoisted(() => ({
	xadd: vi.fn(),
	xreadgroup: vi.fn(),
	xautoclaim: vi.fn(),
	xack: vi.fn(),
	xdel: vi.fn(),
}));
vi.mock("./redis.js", () => ({ aiUsageRedisClient: redis }));
beforeEach(() => vi.resetAllMocks());
it("does not trim billing events", async () => {
	const event = { id: "stable-request" } as AIUsageEvent;
	await publishAIUsage(event);
	expect(redis.xadd).toHaveBeenCalledWith(
		AI_USAGE_STREAM,
		"*",
		"data",
		JSON.stringify(event),
	);
});
it("propagates publish failures to the database fallback", async () => {
	redis.xadd.mockRejectedValue(new Error("unavailable"));
	await expect(
		publishAIUsage({ id: "request" } as AIUsageEvent),
	).rejects.toThrow("unavailable");
});
it("retains identity on pending redelivery", async () => {
	redis.xautoclaim.mockResolvedValue([
		"0-0",
		[["1-0", ["data", '{"id":"stable-request"}']]],
	]);
	expect(await consumeAIUsage(true)).toEqual([
		{ streamId: "1-0", event: { id: "stable-request" } },
	]);
});
it("does not delete when acknowledgement fails", async () => {
	redis.xack.mockRejectedValue(new Error("unavailable"));
	await expect(acknowledgeAIUsage("1-0")).rejects.toThrow();
	expect(redis.xdel).not.toHaveBeenCalled();
});

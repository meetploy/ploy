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
	multi: vi.fn(),
	xack: vi.fn(),
	xdel: vi.fn(),
	exec: vi.fn(),
}));
vi.mock("./redis.js", () => ({ aiUsageRedisClient: redis, NUMBERED: "0-*" }));
const entry = { stream: AI_USAGE_STREAM, streamId: "1-0" } as const;
beforeEach(() => {
	vi.resetAllMocks();
	redis.multi.mockReturnValue(redis);
	redis.xack.mockReturnValue(redis);
	redis.xdel.mockReturnValue(redis);
	redis.exec.mockResolvedValue([
		[null, 1],
		[null, 1],
	]);
});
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
	redis.xautoclaim.mockResolvedValue(["0-0", []]);
	redis.xautoclaim.mockResolvedValueOnce([
		"0-0",
		[["1-0", ["data", '{"id":"stable-request"}']]],
	]);
	expect(await consumeAIUsage(true)).toEqual([
		{ ...entry, event: { id: "stable-request" } },
	]);
});
it("atomically acknowledges and deletes committed events", async () => {
	await acknowledgeAIUsage(entry);
	expect(redis.multi).toHaveBeenCalledOnce();
	expect(redis.xack).toHaveBeenCalledWith(
		AI_USAGE_STREAM,
		"ai_usage_processors",
		"1-0",
	);
	expect(redis.xdel).toHaveBeenCalledWith(AI_USAGE_STREAM, "1-0");
	expect(redis.exec).toHaveBeenCalledOnce();
});
it("propagates acknowledgement transport failures", async () => {
	redis.exec.mockRejectedValue(new Error("unavailable"));
	await expect(acknowledgeAIUsage(entry)).rejects.toThrow();
});
it.each([null, [[new Error("unavailable"), null]]])(
	"propagates aborted or failed acknowledgement transactions",
	async (result) => {
		redis.exec.mockResolvedValue(result);
		await expect(acknowledgeAIUsage(entry)).rejects.toThrow(
			"AI usage acknowledgement failed",
		);
	},
);

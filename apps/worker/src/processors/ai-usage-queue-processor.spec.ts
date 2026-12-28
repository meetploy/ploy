import { beforeEach, expect, it, vi } from "vitest";

import {
	processAIUsageQueue,
	startAIUsageQueueProcessor,
	stopAIUsageQueueProcessor,
} from "./ai-usage-queue-processor.js";

const mocks = vi.hoisted(() => ({
	consume: vi.fn(),
	persist: vi.fn(),
	ack: vi.fn(),
	fail: vi.fn(),
	init: vi.fn(),
}));
vi.mock("@meetploy/cache", () => ({
	consumeAIUsage: mocks.consume,
	acknowledgeAIUsage: mocks.ack,
	initAIUsageStream: mocks.init,
}));
vi.mock("@meetploy/tools", () => ({
	persistAIUsage: mocks.persist,
	createRetryGate: () => ({
		shouldWait: () => false,
		fail: mocks.fail,
		succeed: vi.fn(),
	}),
}));
beforeEach(() => {
	vi.resetAllMocks();
	mocks.consume.mockResolvedValue([]);
});
it("acknowledges only committed events", async () => {
	const entry = { streamId: "1-0", event: { id: "request" } };
	mocks.consume.mockResolvedValueOnce([entry]);
	await processAIUsageQueue();
	expect(mocks.persist).toHaveBeenCalledWith(entry.event);
	expect(mocks.ack).toHaveBeenCalledWith(entry.streamId);
	expect(mocks.persist.mock.invocationCallOrder[0]).toBeLessThan(
		mocks.ack.mock.invocationCallOrder[0],
	);
});
it("leaves failed persistence pending for retry", async () => {
	mocks.consume.mockResolvedValueOnce([
		{ streamId: "1-0", event: { id: "request" } },
	]);
	mocks.persist.mockRejectedValue(new Error("sensitive database detail"));
	await processAIUsageQueue();
	expect(mocks.ack).not.toHaveBeenCalled();
	expect(mocks.fail).toHaveBeenCalledWith(
		"AI usage queue processing failed",
		new Error("AI usage persistence unavailable"),
	);
});
it("retries the same committed event after an ambiguous acknowledgement", async () => {
	const entry = { streamId: "1-0", event: { id: "request" } };
	mocks.consume.mockResolvedValueOnce([entry]);
	mocks.ack.mockRejectedValueOnce(new Error("connection lost"));
	await processAIUsageQueue();
	expect(mocks.fail).toHaveBeenCalledOnce();
	mocks.consume.mockResolvedValueOnce([entry]);
	await processAIUsageQueue();
	expect(mocks.persist.mock.calls).toEqual([[entry.event], [entry.event]]);
	expect(mocks.ack.mock.calls).toEqual([[entry.streamId], [entry.streamId]]);
});
it("stops between two events once its time is used up", async () => {
	vi.useFakeTimers();
	try {
		mocks.consume.mockResolvedValueOnce([]).mockResolvedValueOnce(
			Array.from({ length: 100 }, (_, index) => ({
				streamId: `${index}-0`,
				event: { id: `request-${index}` },
			})),
		);
		// A slow database: 100 events would take 50 seconds.
		mocks.persist.mockImplementation(
			async () =>
				await new Promise((resolve) => {
					setTimeout(resolve, 500);
				}),
		);
		startAIUsageQueueProcessor();
		await vi.advanceTimersByTimeAsync(1000);
		let stopped = false;
		void stopAIUsageQueueProcessor().then(() => {
			stopped = true;
		});
		await vi.advanceTimersByTimeAsync(7000);
		expect(stopped).toBe(false);
		await vi.advanceTimersByTimeAsync(2000);
		expect(stopped).toBe(true);
		// What was stored is acknowledged, the rest stays in the stream.
		expect(mocks.ack.mock.calls.length).toBe(mocks.persist.mock.calls.length);
		expect(mocks.persist.mock.calls.length).toBeLessThan(25);
		expect(mocks.fail).not.toHaveBeenCalled();
	} finally {
		vi.useRealTimers();
	}
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { startPollingLoop } from "./polling.js";

function createLogger() {
	return {
		info: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
	};
}

describe("polling loop", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		// Epoch zero keeps the recorded Date.now() values readable as offsets.
		vi.setSystemTime(0);
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("never overlaps cycles when a poll outlives its interval", async () => {
		let concurrent = 0;
		let maxConcurrent = 0;
		const poll = vi.fn(async () => {
			concurrent++;
			maxConcurrent = Math.max(maxConcurrent, concurrent);
			await new Promise((resolve) => setTimeout(resolve, 5_000));
			concurrent--;
		});

		const loop = startPollingLoop({
			name: "test",
			intervalMs: 1_000,
			poll,
			logger: createLogger(),
			random: () => 0,
		});

		await vi.advanceTimersByTimeAsync(30_000);
		await loop.stop();

		expect(maxConcurrent).toBe(1);
		// A cycle costs 5s of work plus the 1s interval, so 30s fits five of them.
		expect(poll).toHaveBeenCalledTimes(5);
	});

	it("backs off exponentially while failing and recovers immediately", async () => {
		const callTimes: number[] = [];
		let shouldFail = true;
		const poll = vi.fn(async () => {
			callTimes.push(Date.now());
			if (shouldFail) {
				throw new Error("timeout exceeded when trying to connect");
			}
		});

		const loop = startPollingLoop({
			name: "test",
			intervalMs: 1_000,
			poll,
			maxBackoffMs: 10_000,
			logger: createLogger(),
			random: () => 0,
		});

		await vi.advanceTimersByTimeAsync(1_000);
		await vi.advanceTimersByTimeAsync(2_000);
		await vi.advanceTimersByTimeAsync(4_000);
		await vi.advanceTimersByTimeAsync(8_000);
		// Capped at maxBackoffMs from here on.
		await vi.advanceTimersByTimeAsync(10_000);

		expect(callTimes).toEqual([1_000, 3_000, 7_000, 15_000, 25_000]);

		shouldFail = false;
		await vi.advanceTimersByTimeAsync(10_000);
		// Back to the base interval after the successful cycle.
		await vi.advanceTimersByTimeAsync(1_000);

		expect(callTimes.at(-1)).toBe(36_000);
		await loop.stop();
	});

	it("adds jitter so replicas do not retry in lockstep", async () => {
		const callTimes: number[] = [];
		const poll = vi.fn(async () => {
			callTimes.push(Date.now());
			throw new Error("nope");
		});

		const loop = startPollingLoop({
			name: "test",
			intervalMs: 1_000,
			poll,
			jitterRatio: 0.5,
			logger: createLogger(),
			random: () => 1,
		});

		await vi.advanceTimersByTimeAsync(1_000);
		// First retry: 2s backoff + 50% jitter.
		await vi.advanceTimersByTimeAsync(3_000);

		expect(callTimes).toEqual([1_000, 4_000]);
		await loop.stop();
	});

	it("emits one alert per incident instead of one per cycle", async () => {
		const logger = createLogger();
		const poll = vi.fn(async () => {
			throw new Error("timeout exceeded when trying to connect");
		});

		const loop = startPollingLoop({
			name: "test",
			intervalMs: 1_000,
			poll,
			maxBackoffMs: 5_000,
			escalateIntervalMs: 60_000,
			logger,
			random: () => 0,
		});

		await vi.advanceTimersByTimeAsync(120_000);
		await loop.stop();

		// ~25 failing cycles in two minutes, but only the initial alert plus one
		// heartbeat reach error level; the rest are demoted to warn.
		expect(poll.mock.calls.length).toBeGreaterThan(20);
		expect(logger.error).toHaveBeenCalledTimes(2);
		expect(logger.warn.mock.calls.length).toBeGreaterThan(20);
		expect(logger.error).toHaveBeenCalledWith(
			"Polling cycle failed: test",
			expect.objectContaining({ poller: "test", nextRetryInMs: 2_000 }),
		);
	});

	it("logs a recovery once the loop succeeds again", async () => {
		const logger = createLogger();
		let shouldFail = true;
		const poll = vi.fn(async () => {
			if (shouldFail) {
				throw new Error("nope");
			}
		});

		const loop = startPollingLoop({
			name: "test",
			intervalMs: 1_000,
			poll,
			logger,
			random: () => 0,
		});

		await vi.advanceTimersByTimeAsync(1_000);
		shouldFail = false;
		await vi.advanceTimersByTimeAsync(2_000);

		expect(logger.info).toHaveBeenCalledWith(
			"Polling recovered: test",
			expect.objectContaining({ poller: "test", consecutiveFailures: 1 }),
		);

		logger.info.mockClear();
		await vi.advanceTimersByTimeAsync(5_000);
		// Healthy cycles stay silent.
		expect(logger.info).not.toHaveBeenCalled();
		await loop.stop();
	});

	it("stops scheduling and waits for the in-flight cycle", async () => {
		let resolvePoll: (() => void) | undefined;
		const poll = vi.fn(
			() =>
				new Promise<void>((resolve) => {
					resolvePoll = resolve;
				}),
		);

		const loop = startPollingLoop({
			name: "test",
			intervalMs: 1_000,
			poll,
			logger: createLogger(),
			random: () => 0,
		});

		await vi.advanceTimersByTimeAsync(1_000);
		expect(poll).toHaveBeenCalledTimes(1);

		let stopped = false;
		const stopping = loop.stop().then(() => {
			stopped = true;
		});

		await vi.advanceTimersByTimeAsync(0);
		expect(stopped).toBe(false);

		resolvePoll?.();
		await stopping;
		expect(stopped).toBe(true);

		await vi.advanceTimersByTimeAsync(10_000);
		expect(poll).toHaveBeenCalledTimes(1);
	});

	it("can run the first cycle immediately", async () => {
		const poll = vi.fn(async () => {});

		const loop = startPollingLoop({
			name: "test",
			intervalMs: 60_000,
			poll,
			runImmediately: true,
			logger: createLogger(),
			random: () => 0,
		});

		await vi.advanceTimersByTimeAsync(0);
		expect(poll).toHaveBeenCalledTimes(1);
		await loop.stop();
	});
});

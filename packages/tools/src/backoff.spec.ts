import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { backoffDelayMs, createRetryGate } from "./backoff.js";

function createLogger() {
	return {
		info: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
	};
}

describe("backoffDelayMs", () => {
	it("doubles per consecutive failure up to the cap", () => {
		const options = { baseMs: 1_000, maxMs: 10_000, random: () => 0 };

		expect(backoffDelayMs(1, options)).toBe(2_000);
		expect(backoffDelayMs(2, options)).toBe(4_000);
		expect(backoffDelayMs(3, options)).toBe(8_000);
		expect(backoffDelayMs(4, options)).toBe(10_000);
		expect(backoffDelayMs(50, options)).toBe(10_000);
	});

	it("adds at most jitterRatio on top of the delay", () => {
		const options = { baseMs: 1_000, maxMs: 10_000, jitterRatio: 0.25 };

		expect(backoffDelayMs(1, { ...options, random: () => 0 })).toBe(2_000);
		expect(backoffDelayMs(1, { ...options, random: () => 1 })).toBe(2_500);
	});
});

describe("retry gate", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("holds off work until the backoff elapses", () => {
		const gate = createRetryGate({
			maxMs: 10_000,
			random: () => 0,
			logger: createLogger(),
		});

		expect(gate.shouldWait()).toBe(false);

		gate.fail("boom", new Error("boom"));
		expect(gate.shouldWait()).toBe(true);

		vi.advanceTimersByTime(1_999);
		expect(gate.shouldWait()).toBe(true);

		vi.advanceTimersByTime(1);
		expect(gate.shouldWait()).toBe(false);
	});

	it("clears the backoff on success", () => {
		const gate = createRetryGate({ random: () => 0, logger: createLogger() });

		gate.fail("boom", new Error("boom"));
		gate.succeed("recovered");

		expect(gate.shouldWait()).toBe(false);
		expect(gate.consecutiveFailures).toBe(0);
	});

	it("throttles repeated failures to one alert plus heartbeats", () => {
		const logger = createLogger();
		const gate = createRetryGate({
			maxMs: 10_000,
			escalateIntervalMs: 60_000,
			random: () => 0,
			logger,
		});

		for (let i = 0; i < 30; i++) {
			gate.fail("boom", new Error("boom"));
			vi.advanceTimersByTime(10_000);
		}

		expect(logger.error).toHaveBeenCalledTimes(5);
		expect(logger.warn).toHaveBeenCalledTimes(25);
	});

	it("wraps non-Error throwables and reports the next retry", () => {
		const logger = createLogger();
		const gate = createRetryGate({
			baseMs: 1_000,
			random: () => 0,
			logger,
			context: { processor: "live-log" },
		});

		gate.fail("boom", "just a string", { maxRetries: 3 });

		expect(logger.error).toHaveBeenCalledWith(
			"boom",
			expect.objectContaining({
				processor: "live-log",
				maxRetries: 3,
				nextRetryInMs: 2_000,
				err: expect.any(Error),
			}),
		);
	});

	it("logs a recovery only after a failure streak", () => {
		const logger = createLogger();
		const gate = createRetryGate({ random: () => 0, logger });

		gate.succeed("recovered");
		expect(logger.info).not.toHaveBeenCalled();

		gate.fail("boom", new Error("boom"));
		gate.succeed("recovered");
		expect(logger.info).toHaveBeenCalledTimes(1);
	});
});

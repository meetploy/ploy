import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	type Mock,
	vi,
} from "vitest";

import {
	createThrottledErrorLogger,
	type ThrottleLogTarget,
} from "./throttle.js";

function createTarget(): ThrottleLogTarget & {
	info: Mock<ThrottleLogTarget["info"]>;
	warn: Mock<ThrottleLogTarget["warn"]>;
	error: Mock<ThrottleLogTarget["error"]>;
} {
	return {
		info: vi.fn<ThrottleLogTarget["info"]>(),
		warn: vi.fn<ThrottleLogTarget["warn"]>(),
		error: vi.fn<ThrottleLogTarget["error"]>(),
	};
}

describe("throttled error logger", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("logs the first failure at error and the repeats at warn", () => {
		const target = createTarget();
		const throttle = createThrottledErrorLogger(target, {
			escalateIntervalMs: 60_000,
		});

		throttle.fail("db down");
		for (let i = 0; i < 20; i++) {
			vi.advanceTimersByTime(1000);
			throttle.fail("db down");
		}

		expect(target.error).toHaveBeenCalledTimes(1);
		expect(target.warn).toHaveBeenCalledTimes(20);
	});

	it("re-escalates a heartbeat once per escalation interval", () => {
		const target = createTarget();
		const throttle = createThrottledErrorLogger(target, {
			escalateIntervalMs: 60_000,
		});

		// 10 minutes of failing once per second.
		for (let i = 0; i < 600; i++) {
			throttle.fail("db down");
			vi.advanceTimersByTime(1000);
		}

		// One immediate alert plus one heartbeat per minute.
		expect(target.error).toHaveBeenCalledTimes(10);
		expect(target.warn).toHaveBeenCalledTimes(590);
	});

	it("reports the streak length and duration", () => {
		const target = createTarget();
		const throttle = createThrottledErrorLogger(target, {
			escalateIntervalMs: 60_000,
		});

		throttle.fail("db down");
		vi.advanceTimersByTime(5_000);
		throttle.fail("db down");

		expect(target.warn).toHaveBeenCalledWith(
			"db down",
			expect.objectContaining({ consecutiveFailures: 2, failingForMs: 5_000 }),
		);
	});

	it("stays silent on success unless it is recovering", () => {
		const target = createTarget();
		const throttle = createThrottledErrorLogger(target);

		throttle.recover("healthy");
		expect(target.info).not.toHaveBeenCalled();

		throttle.fail("db down");
		vi.advanceTimersByTime(3_000);
		throttle.recover("healthy");

		expect(target.info).toHaveBeenCalledWith(
			"healthy",
			expect.objectContaining({ consecutiveFailures: 1, failingForMs: 3_000 }),
		);
	});

	it("alerts again for a new incident after recovery", () => {
		const target = createTarget();
		const throttle = createThrottledErrorLogger(target, {
			escalateIntervalMs: 60_000,
		});

		throttle.fail("db down");
		throttle.recover("healthy");
		vi.advanceTimersByTime(1000);
		throttle.fail("db down");

		expect(target.error).toHaveBeenCalledTimes(2);
		expect(target.warn).not.toHaveBeenCalled();
	});

	it("starts a new streak when failures are far apart", () => {
		const target = createTarget();
		const throttle = createThrottledErrorLogger(target, {
			escalateIntervalMs: 60_000,
		});

		throttle.fail("db down");
		vi.advanceTimersByTime(60_001);
		throttle.fail("db down");

		expect(target.error).toHaveBeenCalledTimes(2);
		expect(target.error).toHaveBeenLastCalledWith(
			"db down",
			expect.objectContaining({ consecutiveFailures: 1 }),
		);
	});
});

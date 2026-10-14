import { afterEach, describe, expect, it, vi } from "vitest";

import {
	MAX_USAGE_ENTRIES,
	USAGE_TTL_MS,
	WorkerUsageCorrelator,
} from "./worker-usage.js";

afterEach(() => {
	vi.useRealTimers();
});

describe("WorkerUsageCorrelator", () => {
	it("returns usage recorded before it is taken, once", async () => {
		const correlator = new WorkerUsageCorrelator();
		correlator.record("a", { cpuTime: 12, wallTime: 40, outcome: "ok" });

		await expect(correlator.take("a", 0)).resolves.toEqual({
			cpuTime: 12,
			wallTime: 40,
			outcome: "ok",
		});
		expect(correlator.size).toBe(0);
	});

	it("waits for usage recorded after it is requested", async () => {
		vi.useFakeTimers();
		const correlator = new WorkerUsageCorrelator();
		const pending = correlator.take("a", 1_000);
		correlator.record("a", { cpuTime: 5, wallTime: 9 });

		await expect(pending).resolves.toEqual({ cpuTime: 5, wallTime: 9 });
		expect(correlator.size).toBe(0);
	});

	it("resolves undefined when usage never arrives", async () => {
		vi.useFakeTimers();
		const correlator = new WorkerUsageCorrelator();
		const pending = correlator.take("a", 1_000);
		await vi.advanceTimersByTimeAsync(1_000);

		await expect(pending).resolves.toBeUndefined();
		correlator.record("a", { cpuTime: 1, wallTime: 1 });
		expect(correlator.size).toBe(1);
	});

	it("sums repeated reports and keeps a failing outcome", async () => {
		const correlator = new WorkerUsageCorrelator();
		correlator.record("a", {
			cpuTime: 10,
			wallTime: 20,
			outcome: "exceededCpu",
		});
		correlator.record("a", { cpuTime: 3, wallTime: 50, outcome: "ok" });

		await expect(correlator.take("a", 0)).resolves.toEqual({
			cpuTime: 13,
			wallTime: 50,
			outcome: "exceededCpu",
		});
	});

	it("drops expired entries and bounds its size", () => {
		let now = 0;
		const correlator = new WorkerUsageCorrelator(() => now);
		correlator.record("old", { cpuTime: 1, wallTime: 1 });
		now = USAGE_TTL_MS + 1;
		correlator.record("new", { cpuTime: 1, wallTime: 1 });
		expect(correlator.size).toBe(1);

		for (let index = 0; index < MAX_USAGE_ENTRIES + 10; index++) {
			correlator.record(`k${index}`, { cpuTime: 1, wallTime: 1 });
		}
		expect(correlator.size).toBeLessThanOrEqual(MAX_USAGE_ENTRIES);
	});
});

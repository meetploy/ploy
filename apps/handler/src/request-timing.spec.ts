import { describe, expect, it } from "vitest";

import {
	createRequestTimer,
	DEFAULT_TIMING_SAMPLE_RATE,
	shouldRecordTiming,
	timeWorkerLoad,
	timingSampleRate,
} from "./request-timing.js";

function clock(...values: number[]) {
	return () => {
		const value = values.shift();
		if (value === undefined) {
			throw new Error("clock exhausted");
		}
		return value;
	};
}

describe("timingSampleRate", () => {
	it("defaults to one percent", () => {
		expect(timingSampleRate(undefined)).toBe(DEFAULT_TIMING_SAMPLE_RATE);
		// workerd binds an unset environment variable as null.
		expect(timingSampleRate(null)).toBe(DEFAULT_TIMING_SAMPLE_RATE);
		expect(timingSampleRate("")).toBe(DEFAULT_TIMING_SAMPLE_RATE);
		expect(timingSampleRate("nope")).toBe(DEFAULT_TIMING_SAMPLE_RATE);
	});

	it("clamps configured rates", () => {
		expect(timingSampleRate("0.05")).toBe(0.05);
		expect(timingSampleRate("2")).toBe(1);
		expect(timingSampleRate("-1")).toBe(0);
	});
});

describe("shouldRecordTiming", () => {
	it("samples by rate", () => {
		const request = new Request("https://app.example/");
		expect(shouldRecordTiming(request, 0.01, () => 0.005)).toBe(true);
		expect(shouldRecordTiming(request, 0.01, () => 0.5)).toBe(false);
	});

	it("always records when the client opts in", () => {
		const request = new Request("https://app.example/", {
			headers: { "Ploy-Timing": "1" },
		});
		expect(shouldRecordTiming(request, 0, () => 0.99)).toBe(true);
	});
});

describe("createRequestTimer", () => {
	it("reports each phase, a warm load and the handler total", () => {
		const timer = createRequestTimer(clock(0, 12, 15, 40));
		timer.describe("resolve", "miss");
		timer.enter("assets");
		timer.enter("invoke");
		expect(timer.serverTiming()).toBe(
			"ploy-resolve;dur=12.0;desc=miss, ploy-assets;dur=3.0, ploy-invoke;dur=25.0, ploy-load;dur=0.0;desc=warm, ploy-handler;dur=40.0",
		);
	});

	it("reports cold worker loads", () => {
		const timer = createRequestTimer(clock(0, 1, 2, 30));
		timer.enter("assets");
		timer.enter("invoke");
		timer.recordLoad(20.25);
		expect(timer.serverTiming()).toContain("ploy-load;dur=20.3;desc=cold");
	});

	it("omits phases that never ran", () => {
		const timer = createRequestTimer(clock(0, 4));
		expect(timer.serverTiming()).toBe(
			"ploy-resolve;dur=4.0, ploy-handler;dur=4.0",
		);
	});
});

describe("timeWorkerLoad", () => {
	it("returns the loader untouched for unsampled requests", () => {
		const load = async () => "modules";
		expect(timeWorkerLoad(undefined, load)).toBe(load);
	});

	it("records the load as cold even when it fails", async () => {
		const timer = createRequestTimer();
		timer.enter("invoke");
		await expect(
			timeWorkerLoad(timer, async () => {
				throw new Error("missing bundle");
			})(),
		).rejects.toThrow("missing bundle");
		expect(timer.serverTiming()).toMatch(/ploy-load;dur=\d+\.\d;desc=cold/);
	});
});

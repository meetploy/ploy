import { describe, expect, test } from "vitest";

import {
	failureTimeSeries,
	recentFailureBuckets,
	summarizeFailureHours,
} from "./request-failures.js";

function hour(
	periodStart: string,
	deploymentId: string,
	counts: { total?: number; cpu?: number; app?: number } = {},
) {
	const cpu = counts.cpu ?? 0;
	const app = counts.app ?? 0;
	return {
		periodStart: new Date(periodStart),
		deploymentId,
		totalRequests: counts.total ?? 10,
		failedRequests: cpu + app,
		failedCpuLimit: cpu,
		failedMemoryLimit: 0,
		failedException: 0,
		failedTimeout: 0,
		failedApplication: app,
		failedPlatform: 0,
	};
}

describe("summarizeFailureHours", () => {
	test("sums causes across deployments and hours", () => {
		const summary = summarizeFailureHours([
			hour("2026-03-01T10:00:00.000Z", "a", { total: 30, cpu: 2 }),
			hour("2026-03-01T11:00:00.000Z", "b", { total: 10, app: 1, cpu: 1 }),
		]);
		expect(summary.totalRequests).toBe(40);
		expect(summary.failedRequests).toBe(4);
		expect(summary.failureRate).toBe(0.1);
		expect(summary.causes.cpuLimit).toBe(3);
		expect(summary.causes.application).toBe(1);
	});

	test("has no failure rate without traffic", () => {
		expect(summarizeFailureHours([]).failureRate).toBeNull();
	});
});

describe("failureTimeSeries", () => {
	test("fills hours without failures with zero", () => {
		const series = failureTimeSeries(
			["2026-03-01T10:00:00.000Z", "2026-03-01T11:00:00.000Z"],
			[
				hour("2026-03-01T11:00:00.000Z", "a", { cpu: 2 }),
				hour("2026-03-01T11:00:00.000Z", "b", { app: 1 }),
			],
		);
		expect(series).toEqual([
			expect.objectContaining({ failedRequests: 0, cpuLimit: 0 }),
			expect.objectContaining({
				failedRequests: 3,
				cpuLimit: 2,
				application: 1,
			}),
		]);
	});
});

describe("recentFailureBuckets", () => {
	test("takes the newest failing buckets until they cover the limit", () => {
		const buckets = recentFailureBuckets(
			[
				hour("2026-03-01T08:00:00.000Z", "a", { cpu: 5 }),
				hour("2026-03-01T09:00:00.000Z", "a"),
				hour("2026-03-01T10:00:00.000Z", "a", { cpu: 2 }),
				hour("2026-03-01T11:00:00.000Z", "b", { app: 2 }),
			],
			3,
		);
		expect(
			buckets.map((b) => [b.deploymentId, b.periodStart.toISOString()]),
		).toEqual([
			["b", "2026-03-01T11:00:00.000Z"],
			["a", "2026-03-01T10:00:00.000Z"],
		]);
	});
});

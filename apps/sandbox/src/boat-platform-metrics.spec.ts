import { beforeEach, describe, expect, test, vi } from "vitest";

import { BoatRuntime } from "./boat-runtime.js";

import type { RuntimeLaunchSpec } from "@meetploy/sandbox-core";

const recordOperation = vi.hoisted(() => vi.fn());
vi.mock("@meetploy/instrumentation", () => ({
	recordPlatformOperation: recordOperation,
}));

function boatMetricsTests() {
	beforeEach(() => recordOperation.mockReset());
	function runtime(
		resume: ReturnType<typeof vi.fn>,
		snapshots: boolean[] = [true],
	) {
		const api = {
			resume,
			get: vi.fn(() =>
				Promise.resolve({
					sandbox: {
						state: "running",
						snapshotAvailable:
							snapshots.length > 1 ? snapshots.shift() : snapshots[0],
					},
				}),
			),
		};
		return new BoatRuntime({ api: api as never }) as unknown as {
			resumeArchived: (
				handle: string,
				spec: RuntimeLaunchSpec,
				ttl: undefined,
			) => Promise<boolean>;
		};
	}
	test("records a successful physical restore attempt", async () => {
		const resume = vi.fn().mockResolvedValue({});
		await expect(
			runtime(resume).resumeArchived(
				"bx_cached",
				{ env: {} } as RuntimeLaunchSpec,
				undefined,
			),
		).resolves.toBe(true);
		expect(recordOperation.mock.calls).toEqual([
			["sandbox_restore_attempt", "success"],
		]);
	});
	test("counts a failed size attempt and its successful retry", async () => {
		const resume = vi
			.fn()
			.mockRejectedValueOnce(new Error("type_too_small"))
			.mockResolvedValue({});
		await expect(
			runtime(resume).resumeArchived(
				"bx_cached",
				{ env: {}, machineType: "large" } as RuntimeLaunchSpec,
				undefined,
			),
		).resolves.toBe(true);
		expect(resume).toHaveBeenCalledTimes(2);
		expect(recordOperation.mock.calls).toEqual([
			["sandbox_restore_attempt", "failure"],
			["sandbox_restore_attempt", "success"],
		]);
	});
	test("counts a failed restore when the snapshot vanishes before fallback creation", async () => {
		const resume = vi.fn().mockRejectedValue(new Error("snapshot gone"));
		await expect(
			runtime(resume, [true, false]).resumeArchived(
				"bx_cached",
				{ env: {} } as RuntimeLaunchSpec,
				undefined,
			),
		).resolves.toBe(false);
		expect(recordOperation.mock.calls).toEqual([
			["sandbox_restore_attempt", "failure"],
		]);
	});
	test("counts a propagated failed attempt without emitting a lifecycle outcome", async () => {
		const resume = vi.fn().mockRejectedValue(new Error("unavailable"));
		await expect(
			runtime(resume).resumeArchived(
				"bx_cached",
				{ env: {} } as RuntimeLaunchSpec,
				undefined,
			),
		).rejects.toThrow("unavailable");
		expect(recordOperation.mock.calls).toEqual([
			["sandbox_restore_attempt", "failure"],
		]);
	});
}

describe("Boat restore platform attempts", boatMetricsTests);

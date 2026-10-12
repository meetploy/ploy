import { describe, expect, it } from "vitest";

import {
	DEFAULT_WORKER_CPU_LIMIT_MS,
	resolveWorkerCpuLimitMs,
} from "./plan.js";

describe("resolveWorkerCpuLimitMs", () => {
	it.each(["free", "pro", "enterprise"] as const)(
		"uses the %s default",
		(plan) => {
			expect(resolveWorkerCpuLimitMs(plan, {})).toBe(
				DEFAULT_WORKER_CPU_LIMIT_MS[plan],
			);
		},
	);

	it.each([undefined, null, "legacy"])("treats %j as the free plan", (plan) => {
		expect(resolveWorkerCpuLimitMs(plan, {})).toBe(
			DEFAULT_WORKER_CPU_LIMIT_MS.free,
		);
	});

	it("lets the environment override a plan's limit", () => {
		expect(
			resolveWorkerCpuLimitMs("pro", { WORKER_CPU_LIMIT_MS_PRO: " 2500 " }),
		).toBe(2500);
	});

	it("turns the limit off with 0", () => {
		expect(
			resolveWorkerCpuLimitMs("enterprise", {
				WORKER_CPU_LIMIT_MS_ENTERPRISE: "0",
			}),
		).toBeUndefined();
	});

	it.each(["-1", "1.5", "abc"])("ignores an invalid override %j", (value) => {
		expect(
			resolveWorkerCpuLimitMs("free", { WORKER_CPU_LIMIT_MS_FREE: value }),
		).toBe(DEFAULT_WORKER_CPU_LIMIT_MS.free);
	});
});

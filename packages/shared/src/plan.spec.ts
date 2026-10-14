import { describe, expect, it } from "vitest";

import {
	DEFAULT_WORKER_CPU_LIMIT_MS,
	DEFAULT_WORKER_JOB_CPU_LIMIT_MS,
	resolveWorkerCpuLimitMs,
	resolveWorkerJobCpuLimitsMs,
	WORKER_JOB_KINDS,
	workerCpuLimitEnvName,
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

describe("job CPU limits", () => {
	it.each(["free", "pro", "enterprise"] as const)(
		"uses the %s job defaults",
		(plan) => {
			for (const kind of WORKER_JOB_KINDS) {
				expect(resolveWorkerCpuLimitMs(plan, {}, kind)).toBe(
					DEFAULT_WORKER_JOB_CPU_LIMIT_MS[kind][plan],
				);
			}
		},
	);

	// Enterprise requests get a long budget for server-side work, so only the
	// smaller plans keep jobs strictly above requests.
	it.each(["free", "pro"] as const)(
		"gives every %s job more than a request",
		(plan) => {
			for (const kind of WORKER_JOB_KINDS) {
				expect(DEFAULT_WORKER_JOB_CPU_LIMIT_MS[kind][plan]).toBeGreaterThan(
					DEFAULT_WORKER_CPU_LIMIT_MS[plan],
				);
			}
		},
	);

	it("names the overrides per kind and plan", () => {
		expect(workerCpuLimitEnvName("request", "free")).toBe(
			"WORKER_CPU_LIMIT_MS_FREE",
		);
		expect(workerCpuLimitEnvName("cron", "enterprise")).toBe(
			"WORKER_CPU_LIMIT_MS_CRON_ENTERPRISE",
		);
	});

	it("overrides one kind without touching the others", () => {
		const env = { WORKER_CPU_LIMIT_MS_QUEUE_PRO: "9000" };
		expect(resolveWorkerJobCpuLimitsMs("pro", env)).toEqual({
			cron: DEFAULT_WORKER_JOB_CPU_LIMIT_MS.cron.pro,
			queue: 9000,
			timer: DEFAULT_WORKER_JOB_CPU_LIMIT_MS.timer.pro,
			workflow: DEFAULT_WORKER_JOB_CPU_LIMIT_MS.workflow.pro,
		});
		expect(resolveWorkerCpuLimitMs("pro", env)).toBe(
			DEFAULT_WORKER_CPU_LIMIT_MS.pro,
		);
	});

	it("turns a job limit off with 0", () => {
		expect(
			resolveWorkerJobCpuLimitsMs("free", {
				WORKER_CPU_LIMIT_MS_WORKFLOW_FREE: "0",
			}).workflow,
		).toBeUndefined();
	});
});

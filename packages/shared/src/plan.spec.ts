import { describe, expect, it } from "vitest";

import {
	DEFAULT_WORKER_CPU_LIMIT_MS,
	DEFAULT_WORKER_JOB_CONCURRENCY,
	DEFAULT_WORKER_JOB_CPU_LIMIT_MS,
	PLAN_LOG_RETENTION_DAYS,
	resolveLogRetentionDays,
	resolveMonthlyCpuAllowanceMs,
	resolveWorkerCpuLimitMs,
	resolveWorkerJobConcurrency,
	resolveWorkerJobCpuLimitsMs,
	usageLimitsEnforced,
	WORKER_JOB_KINDS,
	workerCpuLimitEnvName,
	workerJobConcurrencyEnvName,
} from "./plan.js";

describe("resolveLogRetentionDays", () => {
	it("keeps logs 3 days on Free, 90 on Pro and a year on Enterprise", () => {
		expect(PLAN_LOG_RETENTION_DAYS).toEqual({
			free: 3,
			pro: 90,
			enterprise: 365,
		});
		expect(resolveLogRetentionDays("enterprise", null)).toBe(365);
	});

	it("prefers the organization's override", () => {
		expect(resolveLogRetentionDays("free", 30)).toBe(30);
	});

	it("treats an unknown plan as Free", () => {
		expect(resolveLogRetentionDays("legacy", undefined)).toBe(3);
	});
});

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
		"gives every %s job at least as much as a request",
		(plan) => {
			for (const kind of WORKER_JOB_KINDS) {
				expect(resolveWorkerCpuLimitMs(plan, {}, kind)).toBe(
					DEFAULT_WORKER_JOB_CPU_LIMIT_MS[kind][plan],
				);
				expect(
					DEFAULT_WORKER_JOB_CPU_LIMIT_MS[kind][plan],
				).toBeGreaterThanOrEqual(DEFAULT_WORKER_CPU_LIMIT_MS[plan]);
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
			email: DEFAULT_WORKER_JOB_CPU_LIMIT_MS.email.pro,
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

describe("job concurrency", () => {
	it("uses the defaults", () => {
		expect(resolveWorkerJobConcurrency("queue", {})).toEqual(
			DEFAULT_WORKER_JOB_CONCURRENCY.queue,
		);
	});

	it("lets the environment override one plan", () => {
		expect(
			resolveWorkerJobConcurrency("cron", {
				[workerJobConcurrencyEnvName("cron", "pro")]: "4",
			}),
		).toEqual({ ...DEFAULT_WORKER_JOB_CONCURRENCY.cron, pro: 4 });
	});

	it.each(["0", "-2", "x"])("ignores the override %j", (value) => {
		expect(
			resolveWorkerJobConcurrency("workflow", {
				WORKER_JOB_CONCURRENCY_WORKFLOW_FREE: value,
			}).free,
		).toBe(DEFAULT_WORKER_JOB_CONCURRENCY.workflow.free);
	});
});

describe("monthly CPU allowance", () => {
	it("leaves enterprise without an allowance", () => {
		expect(resolveMonthlyCpuAllowanceMs({}).enterprise).toBeUndefined();
	});

	it("overrides and removes allowances", () => {
		expect(
			resolveMonthlyCpuAllowanceMs({
				WORKER_MONTHLY_CPU_MS_FREE: "0",
				WORKER_MONTHLY_CPU_MS_PRO: "5",
			}),
		).toEqual({ free: undefined, pro: 5, enterprise: undefined });
	});

	it("enforces only when asked", () => {
		expect(usageLimitsEnforced({})).toBe(false);
		expect(usageLimitsEnforced({ USAGE_LIMITS: "mark" })).toBe(false);
		expect(usageLimitsEnforced({ USAGE_LIMITS: " Enforce " })).toBe(true);
	});
});

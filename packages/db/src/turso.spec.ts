import { beforeEach, describe, expect, it } from "vitest";

import {
	getTursoPitrOldestTimestamp,
	getTursoPitrRetentionDays,
	getTursoPitrRetentionDaysForPlan,
} from "./turso.js";

describe("turso PITR helpers", () => {
	const originalEnv = { ...process.env };

	beforeEach(() => {
		process.env = { ...originalEnv };
		delete process.env.TURSO_PITR_RETENTION_DAYS;
	});

	it("maps known Turso plans to retention windows", () => {
		expect(getTursoPitrRetentionDaysForPlan("starter")).toBe(1);
		expect(getTursoPitrRetentionDaysForPlan("developer")).toBe(10);
		expect(getTursoPitrRetentionDaysForPlan("scaler")).toBe(30);
		expect(getTursoPitrRetentionDaysForPlan("pro")).toBe(90);
		expect(getTursoPitrRetentionDaysForPlan("enterprise")).toBe(90);
		expect(getTursoPitrRetentionDaysForPlan("unknown")).toBeNull();
	});

	it("prefers the retention override env var", async () => {
		process.env.TURSO_PITR_RETENTION_DAYS = "14";

		await expect(getTursoPitrRetentionDays()).resolves.toBe(14);
	});

	it("computes the oldest restore point from the configured retention window", async () => {
		process.env.TURSO_PITR_RETENTION_DAYS = "10";

		const referenceDate = new Date("2026-04-11T00:00:00.000Z");
		await expect(getTursoPitrOldestTimestamp(referenceDate)).resolves.toEqual(
			new Date("2026-04-01T00:00:00.000Z"),
		);
	});
});

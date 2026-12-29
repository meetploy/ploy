import { describe, expect, it } from "vitest";

import {
	DB_ANSWER_RESERVE_MS,
	DB_BUDGET_HEADER,
	DB_BUDGETS_MS,
	DB_RETRY_DELAY_MAX_MS,
	dbRequestBudget,
	parseDbBudget,
	planDbAttempts,
} from "./db-budget.js";

describe("planDbAttempts", () => {
	it.each([
		["worker", 9_500, 4_500, 3_166, 1_500],
		["platform", 9_000, 4_250, 3_000, 1_500],
		["console", 29_500, 14_500, 9_833, undefined],
		["longRunning", 299_500, 15_000, 10_000, undefined],
	] as const)(
		"%s: answers in %d ms, repeats a silent read after %d ms, connects in %d ms",
		(
			name,
			answerWithinMs,
			readAttemptMs,
			connectTimeoutMs,
			earlyReadCopyMs,
		) => {
			expect(planDbAttempts(DB_BUDGETS_MS[name])).toEqual({
				answerWithinMs,
				readAttempts: 2,
				readAttemptMs,
				connectTimeoutMs,
				earlyReadCopyMs,
			});
		},
	);

	it("fits two attempts, the pause and the answer into any budget it splits", () => {
		for (let budgetMs = 1; budgetMs <= 40_000; budgetMs += 37) {
			const plan = planDbAttempts(budgetMs);
			expect(plan.readAttemptMs).toBeGreaterThan(0);
			if (plan.readAttempts === 2) {
				expect(
					plan.readAttemptMs * 2 + DB_RETRY_DELAY_MAX_MS + DB_ANSWER_RESERVE_MS,
				).toBeLessThanOrEqual(budgetMs);
			}
		}
	});

	it("does not split a budget too small for two attempts", () => {
		expect(planDbAttempts(1_000)).toEqual({
			answerWithinMs: 500,
			readAttempts: 1,
			readAttemptMs: 500,
			connectTimeoutMs: 3_000,
		});
	});
});

describe("request budget", () => {
	it("round-trips through the header", () => {
		const { headers } = dbRequestBudget(DB_BUDGETS_MS.console);
		expect(parseDbBudget(headers[DB_BUDGET_HEADER], 1)).toBe(30_000);
	});

	it("falls back on a missing or invalid header and caps a huge one", () => {
		for (const header of [undefined, null, "", "abc", "-5", "0", "1.5"]) {
			expect(parseDbBudget(header, 10_000)).toBe(10_000);
		}
		expect(parseDbBudget("99999999", 10_000)).toBe(DB_BUDGETS_MS.longRunning);
	});
});

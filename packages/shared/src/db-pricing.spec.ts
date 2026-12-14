import { describe, expect, test } from "vitest";

import { dbUsagePrice } from "./db-pricing.js";

describe("dbUsagePrice", () => {
	test("charges $1 per billion rows read", () => {
		expect(dbUsagePrice(1_000_000_000, 0)).toBe("1");
		expect(dbUsagePrice(5, 0)).toBe("0.000000005");
	});

	test("charges $1 per million rows written", () => {
		expect(dbUsagePrice(0, 1_000_000)).toBe("1");
		expect(dbUsagePrice(0, 3)).toBe("0.000003");
	});

	test("prices a month of provider-metered usage exactly", () => {
		expect(dbUsagePrice(7_734_810_126, 2_185_143)).toBe("9.919953126");
	});

	test("prices nothing for empty or invalid counts", () => {
		expect(dbUsagePrice(0, 0)).toBe("0");
		expect(dbUsagePrice(-5, Number.NaN)).toBe("0");
	});
});

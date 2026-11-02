import { beforeEach, expect, test, vi } from "vitest";

import { processProductAnalyticsRevenueJob } from "./product-analytics-revenue.js";

const mocks = vi.hoisted(() => ({ project: vi.fn(), cleanup: vi.fn() }));
vi.mock("@meetploy/tools/product-analytics-revenue", () => ({
	processRevenueOutbox: mocks.project,
	cleanupRevenueFacts: mocks.cleanup,
}));
beforeEach(() => {
	vi.resetAllMocks();
	mocks.project.mockResolvedValue(0);
	mocks.cleanup.mockResolvedValue(undefined);
});
test("scheduled job projects durable inbox and bounds cleanup", async () => {
	await processProductAnalyticsRevenueJob();
	expect(mocks.project).toHaveBeenCalledWith(100);
	expect(mocks.cleanup).toHaveBeenCalledWith(1000);
});
test("projection failure propagates for scheduled retry, never marks accepted work lost", async () => {
	mocks.project.mockRejectedValue(new Error("fixture interrupted"));
	await expect(processProductAnalyticsRevenueJob()).rejects.toThrow(
		"fixture interrupted",
	);
	expect(mocks.cleanup).not.toHaveBeenCalled();
});

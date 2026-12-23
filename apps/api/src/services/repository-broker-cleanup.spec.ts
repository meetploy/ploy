import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { startRepositoryBrokerCleanup } from "./repository-broker-cleanup.js";

const f = vi.hoisted(() => ({ cleanup: vi.fn(), warn: vi.fn() }));
vi.mock("./repository-broker.js", () => ({
	cleanupRepositoryLeases: f.cleanup,
}));
vi.mock("./repository-broker-customer.js", () => ({
	cleanupCustomerConsents: vi.fn(async () => undefined),
}));
vi.mock("@meetploy/logger", () => ({ logger: { warn: f.warn } }));
describe("durable repository credential cleanup driver", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		f.cleanup.mockReset().mockResolvedValue({ attempted: 0, pending: 0 });
		f.warn.mockReset();
	});
	afterEach(() => {
		vi.clearAllTimers();
		vi.useRealTimers();
	});
	it("retries persisted leases immediately on startup and every ten seconds", async () => {
		const stop = startRepositoryBrokerCleanup();
		await vi.advanceTimersByTimeAsync(0);
		expect(f.cleanup).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(10000);
		expect(f.cleanup).toHaveBeenCalledTimes(2);
		stop();
		await vi.advanceTimersByTimeAsync(20000);
		expect(f.cleanup).toHaveBeenCalledTimes(2);
	});
	it("does not overlap cleanup passes and never logs provider error payloads", async () => {
		let release!: () => void;
		f.cleanup.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					release = () => resolve({ attempted: 1, pending: 1 });
				}),
		);
		const stop = startRepositoryBrokerCleanup();
		await vi.advanceTimersByTimeAsync(20000);
		expect(f.cleanup).toHaveBeenCalledTimes(1);
		release();
		await vi.advanceTimersByTimeAsync(0);
		expect(f.warn).toHaveBeenCalledWith(
			"Repository credential revocation remains pending",
			{ pending: 1 },
		);
		f.cleanup.mockRejectedValueOnce(
			new Error("sensitive provider authorization payload"),
		);
		await vi.advanceTimersByTimeAsync(10000);
		expect(JSON.stringify(f.warn.mock.calls)).not.toContain("sensitive");
		stop();
	});
});

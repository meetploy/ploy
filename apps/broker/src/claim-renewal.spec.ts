import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { withRenewedClaim } from "./claim-renewal.js";

beforeEach(() => {
	vi.useFakeTimers();
});

afterEach(() => {
	vi.useRealTimers();
});

function deferred<T>() {
	let resolve: (value: T) => void = () => undefined;
	const promise = new Promise<T>((settle) => (resolve = settle));
	return { promise, resolve };
}

test("a failed renewal stops neither the work nor later renewals", async () => {
	const work = deferred<string>();
	const renew = vi.fn(() => Promise.resolve<unknown>(undefined));
	renew.mockRejectedValueOnce(new Error("database down"));
	const result = withRenewedClaim(20_000, renew, () => work.promise);

	// Tried again after two seconds, not after another 20.
	await vi.advanceTimersByTimeAsync(22_000);
	expect(renew).toHaveBeenCalledTimes(2);

	work.resolve("done");
	expect(await result).toBe("done");
	await vi.advanceTimersByTimeAsync(40_000);
	expect(renew).toHaveBeenCalledTimes(2);
});

test("a slow renewal ends before the next one starts and the work returns", async () => {
	const slow = deferred<undefined>();
	const renew = vi.fn(() => Promise.resolve<unknown>(undefined));
	renew.mockReturnValueOnce(slow.promise);
	const ended = vi.fn();
	const result = withRenewedClaim(1_000, renew, async () => {
		await new Promise((resolve) => setTimeout(resolve, 2_500));
	}).then(ended);

	await vi.advanceTimersByTimeAsync(3_000);
	expect(renew).toHaveBeenCalledTimes(1);
	expect(ended).not.toHaveBeenCalled();

	slow.resolve(undefined);
	await result;
	expect(renew).toHaveBeenCalledTimes(1);
});

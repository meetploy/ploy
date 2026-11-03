import { setTimeout as delay } from "node:timers/promises";

import { ResponseError } from "@boatdev/sdk";
import { expect, test, vi } from "vitest";

import { describeBoatError, isRetryableDirectFailure } from "./boat-runtime.js";

function failure() {
	const response = Response.json(
		{
			code: "sandbox_direct_failed",
			error: { details: { retryable: true } },
			privateEcho: "PUBLIC-SYNTHETIC-DO-NOT-CACHE",
		},
		{ status: 502 },
	);
	return { response, error: new ResponseError(response) };
}
async function consumedAfterFirstCapture() {
	const { response, error } = failure();
	const clone = vi.spyOn(response, "clone");
	expect(await isRetryableDirectFailure(error)).toBe(true);
	if (!response.bodyUsed) {
		await response.text();
	}
	expect(response.bodyUsed).toBe(true);
	for (let i = 0; i < 5; i++) {
		await delay(10);
		expect(await isRetryableDirectFailure(error)).toBe(true);
		expect(await describeBoatError(error)).toBe(
			"HTTP 502 sandbox_direct_failed",
		);
	}
	expect(clone).toHaveBeenCalledTimes(1);
}
async function concurrentCapture() {
	const { response, error } = failure();
	const clone = vi.spyOn(response, "clone");
	expect(
		await Promise.all([
			isRetryableDirectFailure(error),
			describeBoatError(error),
			isRetryableDirectFailure(error),
		]),
	).toEqual([true, "HTTP 502 sandbox_direct_failed", true]);
	expect(clone).toHaveBeenCalledTimes(1);
}
async function alreadyConsumed() {
	const { response, error } = failure();
	await response.text();
	const clone = vi.spyOn(response, "clone");
	expect(await isRetryableDirectFailure(error)).toBe(false);
	expect(await describeBoatError(error)).toBe("HTTP 502");
	expect(clone).not.toHaveBeenCalled();
}
async function uncloneable() {
	const { response, error } = failure();
	const clone = vi.spyOn(response, "clone").mockImplementation(() => {
		throw new TypeError("PUBLIC-SYNTHETIC-DO-NOT-CACHE");
	});
	expect(await isRetryableDirectFailure(error)).toBe(false);
	expect(await describeBoatError(error)).toBe("HTTP 502");
	expect(clone).toHaveBeenCalledTimes(1);
}
async function timedActualSdkReuse() {
	const { response, error } = failure();
	const clone = vi.spyOn(response, "clone");
	for (let i = 0; i < 12; i++) {
		expect(await isRetryableDirectFailure(error)).toBe(true);
		await delay(10);
		expect(await describeBoatError(error)).toBe(
			"HTTP 502 sandbox_direct_failed",
		);
	}
	expect(clone).toHaveBeenCalledTimes(1);
}
test(
	"actual SDK error facts survive later original-body consumption and timed reuse",
	consumedAfterFirstCapture,
);
test("concurrent error classifiers capture one body once", concurrentCapture);
test(
	"a body already consumed before first capture fails closed without cloning",
	alreadyConsumed,
);
test(
	"a synchronous Response.clone failure becomes unknown public facts, not a clone exception",
	uncloneable,
);
test(
	"actual ResponseError reused across timed classifiers never re-clones its body",
	timedActualSdkReuse,
);

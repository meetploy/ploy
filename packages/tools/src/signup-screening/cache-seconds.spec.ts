import { expect, test } from "vitest";

import { withRequestLogContext } from "@meetploy/logger";

import { cacheSeconds } from "./cache-seconds.js";

const TIME = Date.parse("2026-01-01T10:20:30.400Z");

test("an entry goes away at a full hour with request logs off", async () => {
	await withRequestLogContext({ requestLogs: "off" }, () => {
		expect(cacheSeconds(3600, TIME)).toBe(3600 + 39 * 60 + 30);
		expect(cacheSeconds(3600, Date.parse("2026-01-01T10:00:00Z"))).toBe(3600);
		return Promise.resolve();
	});
});

test("it stays as long as asked otherwise", () => {
	expect(cacheSeconds(3600, TIME)).toBe(3600);
});

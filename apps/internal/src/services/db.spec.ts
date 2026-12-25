import { afterEach, expect, it, vi } from "vitest";

import { withRequestLogContext } from "@meetploy/logger";
import { REQUEST_LOGS_HEADER } from "@meetploy/shared";

import { dbService } from "./db.js";

afterEach(() => vi.unstubAllGlobals());

it.each([
	["off", { ids: [], header: "off" }],
	["undecided", { ids: [], header: "off" }],
	["full", { ids: ["request", "attempt"], header: null }],
] as const)(
	"tells the DB service about a request with %s",
	async (requestLogs, expected) => {
		const fetch = vi.fn((_url: string, _init: RequestInit) =>
			Promise.resolve(Response.json({ success: true, results: [] })),
		);
		vi.stubGlobal("fetch", fetch);
		await withRequestLogContext(
			{ requestId: "request", attemptId: "attempt", requestLogs },
			async () => await dbService.query("database", "SELECT 1"),
		);
		const headers = new Headers(fetch.mock.lastCall?.[1].headers);
		expect(headers.get(REQUEST_LOGS_HEADER)).toBe(expected.header);
		expect(
			["X-Request-Id", "X-Ploy-Attempt-Id"].flatMap(
				(name) => headers.get(name) ?? [],
			),
		).toEqual(expected.ids);
	},
);

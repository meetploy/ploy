import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

import {
	closeRedisClient,
	deleteDeadLetterLogs,
	LIVE_LOG_DEAD_LETTER_STREAM,
	LIVE_LOG_STREAM,
	oldestWaitingLogTime,
	REQUEST_LOG_DEAD_LETTER_STREAM,
	REQUEST_LOG_STREAM,
	streamsRedisClient,
} from "./redis.js";

type StreamEntry = [id: string, fields: string[]];

// Other specs use the streams themselves at the same time.
function fakeStreams(streams: Record<string, StreamEntry[]>) {
	vi.spyOn(streamsRedisClient, "xrange").mockImplementation(((
		stream: string,
		start: string,
		_end: string,
		_count: string,
		count: number,
	) => {
		const entries = streams[stream] ?? [];
		const from = start.startsWith("(")
			? entries.findIndex(([id]) => id === start.slice(1)) + 1
			: 0;
		return Promise.resolve(entries.slice(from, from + count));
	}) as never);
	return vi
		.spyOn(streamsRedisClient, "xdel")
		.mockImplementation(((_stream: string, ...ids: string[]) =>
			Promise.resolve(ids.length)) as never);
}

const entry = (id: string, deploymentId?: string): StreamEntry => [
	id,
	["reason", "failed", "data", JSON.stringify({ deploymentId })],
];

afterEach(() => {
	vi.restoreAllMocks();
});
afterAll(async () => {
	await closeRedisClient();
});

describe("oldestWaitingLogTime", () => {
	it("is the first entry of both streams", async () => {
		fakeStreams({});
		expect(await oldestWaitingLogTime()).toBeNull();
		fakeStreams({
			[REQUEST_LOG_STREAM]: [entry("5000-0"), entry("6000-0")],
			[LIVE_LOG_STREAM]: [entry("4000-1")],
		});
		expect(await oldestWaitingLogTime()).toEqual(new Date(4000));
	});
});

describe("deleteDeadLetterLogs", () => {
	it("deletes only the entries of the deployments, however many there are", async () => {
		const xdel = fakeStreams({
			[REQUEST_LOG_DEAD_LETTER_STREAM]: Array.from({ length: 1201 }, (_, i) =>
				entry(`${i}-0`, i % 400 === 0 ? "own" : "foreign"),
			),
			[LIVE_LOG_DEAD_LETTER_STREAM]: [entry("1-0"), entry("2-0", "own")],
		});
		expect(await deleteDeadLetterLogs(new Set(["own"]))).toBe(5);
		expect(xdel.mock.calls.map((call) => call.slice(1))).toEqual([
			["0-0", "400-0"],
			["800-0"],
			["1200-0"],
			["2-0"],
		]);
	});
});

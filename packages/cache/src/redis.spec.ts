import { beforeEach, describe, expect, it, vi } from "vitest";

import {
	BUILD_LOG_CONSUMER_GROUP,
	BUILD_LOG_DEAD_LETTER_STREAM,
	BUILD_LOG_STREAM,
	acknowledgeLogEntries,
	moveToDeadLetterQueue,
	publishLogEntry,
} from "./redis.js";

const redisMocks = vi.hoisted(() => ({
	xack: vi.fn(),
	xadd: vi.fn(),
	xdel: vi.fn(),
	on: vi.fn(),
}));

vi.mock("ioredis", () => {
	class MockRedis {
		public xack = redisMocks.xack;
		public xadd = redisMocks.xadd;
		public xdel = redisMocks.xdel;
		public on = redisMocks.on;
	}

	return {
		Redis: MockRedis,
	};
});

vi.mock("@meetploy/logger", () => ({
	logger: {
		debug: vi.fn(),
		error: vi.fn(),
		info: vi.fn(),
		warn: vi.fn(),
	},
}));

describe("redis stream retention", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		redisMocks.xack.mockResolvedValue(1);
		redisMocks.xadd.mockResolvedValue("1-0");
		redisMocks.xdel.mockResolvedValue(1);
	});

	it("bounds published stream entries with MAXLEN", async () => {
		await publishLogEntry({
			id: "log_1",
			deploymentId: "dep_1",
			level: "info",
			message: { message: "hello" },
			createdAt: "2026-03-16T00:00:00.000Z",
		});

		expect(redisMocks.xadd).toHaveBeenCalledWith(
			BUILD_LOG_STREAM,
			"MAXLEN",
			"~",
			10000,
			"*",
			"data",
			expect.any(String),
		);
	});

	it("deletes acknowledged entries from the source stream", async () => {
		await acknowledgeLogEntries(["1-0", "2-0"]);

		expect(redisMocks.xack).toHaveBeenCalledWith(
			BUILD_LOG_STREAM,
			BUILD_LOG_CONSUMER_GROUP,
			"1-0",
			"2-0",
		);
		expect(redisMocks.xdel).toHaveBeenCalledWith(
			BUILD_LOG_STREAM,
			"1-0",
			"2-0",
		);
	});

	it("keeps dead-letter streams bounded and removes the original entry", async () => {
		await moveToDeadLetterQueue(
			{
				id: "log_1",
				deploymentId: "dep_1",
				level: "error",
				message: { message: "boom" },
				createdAt: "2026-03-16T00:00:00.000Z",
				streamId: "9-0",
				deliveryCount: 21,
			},
			"Exceeded retries",
		);

		expect(redisMocks.xadd).toHaveBeenCalledWith(
			BUILD_LOG_DEAD_LETTER_STREAM,
			"MAXLEN",
			"~",
			1000,
			"*",
			"data",
			expect.any(String),
			"reason",
			"Exceeded retries",
			"originalStreamId",
			"9-0",
			"failedAt",
			expect.any(String),
		);
		expect(redisMocks.xack).toHaveBeenCalledWith(
			BUILD_LOG_STREAM,
			BUILD_LOG_CONSUMER_GROUP,
			"9-0",
		);
		expect(redisMocks.xdel).toHaveBeenCalledWith(BUILD_LOG_STREAM, "9-0");
	});
});

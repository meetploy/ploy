import { beforeEach, describe, expect, it, vi } from "vitest";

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

const loggerMocks = vi.hoisted(() => ({
	debug: vi.fn(),
	error: vi.fn(),
	info: vi.fn(),
	warn: vi.fn(),
}));

vi.mock("@meetploy/logger", () => ({
	logger: loggerMocks,
}));

async function importRedisModule() {
	vi.resetModules();
	return await import("./redis.js");
}

describe("redis stream retention", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		delete process.env.REDIS_DEAD_LETTER_STREAM_MAX_LENGTH;
		redisMocks.xack.mockResolvedValue(1);
		redisMocks.xadd.mockResolvedValue("1-0");
		redisMocks.xdel.mockResolvedValue(1);
	});

	it("publishes active stream entries without MAXLEN trimming", async () => {
		const { BUILD_LOG_STREAM, publishLogEntry } = await importRedisModule();

		await publishLogEntry({
			id: "log_1",
			deploymentId: "dep_1",
			level: "info",
			message: { message: "hello" },
			createdAt: "2026-03-16T00:00:00.000Z",
		});

		expect(redisMocks.xadd).toHaveBeenCalledWith(
			BUILD_LOG_STREAM,
			"*",
			"data",
			expect.any(String),
		);
	});

	it("deletes acknowledged entries only after every ID is acknowledged", async () => {
		const {
			BUILD_LOG_CONSUMER_GROUP,
			BUILD_LOG_STREAM,
			acknowledgeLogEntries,
		} = await importRedisModule();

		redisMocks.xack.mockResolvedValueOnce(2);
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

	it("does not delete entries if Redis acknowledges fewer IDs than expected", async () => {
		const { acknowledgeLogEntries } = await importRedisModule();

		redisMocks.xack.mockResolvedValueOnce(1);

		await expect(acknowledgeLogEntries(["1-0", "2-0"])).rejects.toThrow(
			"Acknowledged 1 of 2 Redis stream entries",
		);
		expect(redisMocks.xdel).not.toHaveBeenCalled();
		expect(loggerMocks.error).toHaveBeenCalledWith(
			"Failed to acknowledge all Redis stream entries",
			expect.objectContaining({
				expectedCount: 2,
				acknowledgedCount: 1,
			}),
		);
	});

	it("keeps dead-letter streams bounded using the configured env value", async () => {
		process.env.REDIS_DEAD_LETTER_STREAM_MAX_LENGTH = "42";
		const {
			BUILD_LOG_CONSUMER_GROUP,
			BUILD_LOG_DEAD_LETTER_STREAM,
			BUILD_LOG_STREAM,
			moveToDeadLetterQueue,
		} = await importRedisModule();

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
			42,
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

	it("falls back to the default dead-letter cap when env is invalid", async () => {
		process.env.REDIS_DEAD_LETTER_STREAM_MAX_LENGTH = "0";
		const { BUILD_LOG_DEAD_LETTER_STREAM, moveToDeadLetterQueue } =
			await importRedisModule();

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
		expect(loggerMocks.warn).toHaveBeenCalledWith(
			"Invalid Redis stream length configuration, using fallback",
			expect.objectContaining({
				envVar: "REDIS_DEAD_LETTER_STREAM_MAX_LENGTH",
				value: "0",
				fallback: 1000,
			}),
		);
	});
});

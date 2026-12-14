import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
	createQueueHandlers,
	createQueueProcessor,
	QUEUE_ABANDONED_DELIVERY_ERROR,
	QUEUE_IN_FLIGHT_GRACE_SECONDS,
	QUEUE_MAX_ATTEMPTS,
	queueConsumerRetryDelayMs,
	queueDeliveryRetryDelayMs,
} from "@/services/queue-service.js";
import { openDatabase, type SqliteDatabase } from "@/utils/sqlite-db.js";
import { applyEmulatorSchema } from "@/utils/sqlite.js";

const WORKER_URL = "http://worker.test";

interface MessageRow {
	status: string;
	attempt: number;
	visible_at: number;
	last_error: string | null;
	delivery_id: string | null;
}

function createTestApp(db: SqliteDatabase) {
	const handlers = createQueueHandlers(db);
	const app = new Hono();
	app.post("/queue/send", handlers.sendHandler);
	app.post("/queue/receive", handlers.receiveHandler);
	app.post("/queue/ack", handlers.ackHandler);
	app.post("/queue/retry", handlers.retryHandler);
	return app;
}

async function post<T>(app: Hono, path: string, body: unknown): Promise<T> {
	const response = await app.request(path, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
	return (await response.json()) as T;
}

function readMessage(db: SqliteDatabase, id: string): MessageRow {
	return db
		.prepare(
			`SELECT status, attempt, visible_at, last_error, delivery_id
			 FROM queue_messages WHERE id = ?`,
		)
		.get(id) as MessageRow;
}

/** Makes a message that is waiting out its backoff visible again. */
function makeVisible(db: SqliteDatabase, id: string): void {
	db.prepare(`UPDATE queue_messages SET visible_at = 0 WHERE id = ?`).run(id);
}

describe("queue retry policy", () => {
	let db: SqliteDatabase;
	let app: Hono;

	beforeEach(() => {
		db = openDatabase(":memory:");
		applyEmulatorSchema(db);
		app = createTestApp(db);
		vi.spyOn(console, "log").mockImplementation(() => {});
	});

	afterEach(() => {
		vi.restoreAllMocks();
		db.close();
	});

	async function send(payload: unknown): Promise<string> {
		const { messageId } = await post<{ messageId: string }>(
			app,
			"/queue/send",
			{ queueName: "tasks", payload },
		);
		return messageId;
	}

	test("uses the production backoff schedules", () => {
		expect([1, 2, 3, 7, 20].map(queueDeliveryRetryDelayMs)).toEqual([
			1000, 2000, 4000, 60_000, 60_000,
		]);
		expect([1, 2, 3, 9, 20].map(queueConsumerRetryDelayMs)).toEqual([
			2000, 4000, 8000, 300_000, 300_000,
		]);
	});

	test("dead-letters a pushed message after its last failed attempt", async () => {
		const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(
			async () =>
				new Response(JSON.stringify({ success: false, error: "boom" }), {
					status: 500,
				}),
		);
		const processor = createQueueProcessor(db, { TASKS: "tasks" }, WORKER_URL);
		const id = await send({ n: 1 });

		for (let attempt = 1; attempt <= QUEUE_MAX_ATTEMPTS; attempt++) {
			makeVisible(db, id);
			const before = Math.floor(Date.now() / 1000);
			await processor.processOnce();
			const row = readMessage(db, id);
			expect(row.attempt).toBe(attempt);
			expect(row.last_error).toContain("Handler returned 500");
			if (attempt < QUEUE_MAX_ATTEMPTS) {
				expect(row.status).toBe("pending");
				expect(row.visible_at).toBeGreaterThanOrEqual(
					before + queueDeliveryRetryDelayMs(attempt) / 1000,
				);
			} else {
				expect(row.status).toBe("dead_letter");
				expect(row.delivery_id).toBeNull();
			}
		}

		makeVisible(db, id);
		await processor.processOnce();
		expect(fetchMock).toHaveBeenCalledTimes(QUEUE_MAX_ATTEMPTS);
		expect(
			fetchMock.mock.calls.map(
				([, init]) =>
					new Headers(init?.headers).get("X-Ploy-Message-Attempt") ?? "",
			),
		).toEqual(["1", "2", "3"]);
	});

	test("treats a 200 response with success false as a failure", async () => {
		vi.spyOn(globalThis, "fetch").mockImplementation(
			async () =>
				new Response(JSON.stringify({ success: false, error: "rejected" })),
		);
		const processor = createQueueProcessor(db, { TASKS: "tasks" }, WORKER_URL);
		const id = await send({ n: 1 });

		await processor.processOnce();

		expect(readMessage(db, id)).toMatchObject({
			status: "pending",
			attempt: 1,
			last_error: "rejected",
		});
	});

	test("treats a 200 response that is not a handler result as a failure", async () => {
		vi.spyOn(globalThis, "fetch").mockImplementation(
			async () => new Response("<html>user fetch handler</html>"),
		);
		const processor = createQueueProcessor(db, { TASKS: "tasks" }, WORKER_URL);
		const id = await send({ n: 1 });

		await processor.processOnce();

		const row = readMessage(db, id);
		expect(row.status).toBe("pending");
		expect(row.last_error).toMatch(/^Handler returned an invalid response/);
	});

	test("recovers a delivery abandoned past its visibility timeout and grace", async () => {
		vi.spyOn(globalThis, "fetch").mockImplementation(
			async () => new Response(JSON.stringify({ success: true })),
		);
		const processor = createQueueProcessor(db, { TASKS: "tasks" }, WORKER_URL);
		const id = await send({ n: 1 });
		const now = Math.floor(Date.now() / 1000);
		db.prepare(
			`UPDATE queue_messages
			 SET status = 'processing', delivery_id = 'gone', attempt = 1, visible_at = ?, updated_at = ?
			 WHERE id = ?`,
		).run(now - 1, now - 60, id);

		await processor.processOnce();
		expect(readMessage(db, id).status).toBe("processing");

		db.prepare(`UPDATE queue_messages SET updated_at = ? WHERE id = ?`).run(
			now - QUEUE_IN_FLIGHT_GRACE_SECONDS,
			id,
		);
		await processor.processOnce();
		expect(readMessage(db, id)).toMatchObject({
			status: "pending",
			attempt: 1,
			delivery_id: null,
			last_error: QUEUE_ABANDONED_DELIVERY_ERROR,
		});

		makeVisible(db, id);
		await processor.processOnce();
		expect(readMessage(db, id)).toMatchObject({
			status: "acknowledged",
			attempt: 2,
		});
	});

	test("dead-letters an abandoned last attempt when a consumer receives", async () => {
		const id = await send({ n: 1 });
		const stale = Math.floor(Date.now() / 1000) - QUEUE_IN_FLIGHT_GRACE_SECONDS;
		db.prepare(
			`UPDATE queue_messages
			 SET status = 'processing', delivery_id = NULL, attempt = ?, visible_at = ?, updated_at = ?
			 WHERE id = ?`,
		).run(QUEUE_MAX_ATTEMPTS, stale, stale, id);

		const { messages } = await post<{ messages: unknown[] }>(
			app,
			"/queue/receive",
			{ queueName: "tasks" },
		);

		expect(messages).toEqual([]);
		expect(readMessage(db, id)).toMatchObject({
			status: "dead_letter",
			last_error: QUEUE_ABANDONED_DELIVERY_ERROR,
		});
	});

	test("acknowledges a message once a retry succeeds", async () => {
		const fetchMock = vi
			.spyOn(globalThis, "fetch")
			.mockRejectedValueOnce(new Error("connection refused"))
			.mockImplementation(
				async () => new Response(JSON.stringify({ success: true })),
			);
		const processor = createQueueProcessor(db, { TASKS: "tasks" }, WORKER_URL);
		const id = await send({ n: 1 });

		await processor.processOnce();
		expect(readMessage(db, id)).toMatchObject({
			status: "pending",
			last_error: "connection refused",
		});

		makeVisible(db, id);
		await processor.processOnce();
		expect(readMessage(db, id)).toMatchObject({
			status: "acknowledged",
			attempt: 2,
		});
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	test("dead-letters a pulled message the consumer retries too often", async () => {
		const id = await send({ n: 1 });
		const outcomes: string[] = [];

		for (let attempt = 1; attempt <= QUEUE_MAX_ATTEMPTS; attempt++) {
			makeVisible(db, id);
			const { messages } = await post<{
				messages: Array<{ id: string; deliveryId: string; attempt: number }>;
			}>(app, "/queue/receive", { queueName: "tasks" });
			expect(messages).toHaveLength(1);
			expect(messages[0]?.attempt).toBe(attempt);
			const result = await post<{ success: boolean; outcome: string }>(
				app,
				"/queue/retry",
				{
					messageId: id,
					deliveryId: messages[0]?.deliveryId,
					error: `failure ${String(attempt)}`,
				},
			);
			outcomes.push(result.outcome);
		}

		expect(outcomes).toEqual(["retry", "retry", "dead_letter"]);
		expect(readMessage(db, id)).toMatchObject({
			status: "dead_letter",
			last_error: "failure 3",
		});

		makeVisible(db, id);
		const { messages } = await post<{ messages: unknown[] }>(
			app,
			"/queue/receive",
			{ queueName: "tasks" },
		);
		expect(messages).toEqual([]);
	});

	test("redelivers after the delay a handler asked for", async () => {
		vi.spyOn(globalThis, "fetch").mockImplementation(
			async () =>
				new Response(
					JSON.stringify({
						success: false,
						error: "Retry requested (attempt 1/3)",
						retryDelayMs: 120_000,
					}),
					{ status: 500 },
				),
		);
		const processor = createQueueProcessor(db, { TASKS: "tasks" }, WORKER_URL);
		const id = await send({ n: 1 });

		const before = Math.floor(Date.now() / 1000);
		await processor.processOnce();

		const row = readMessage(db, id);
		expect(row).toMatchObject({
			status: "pending",
			attempt: 1,
			last_error: "Retry requested (attempt 1/3)",
		});
		expect(row.visible_at).toBeGreaterThanOrEqual(before + 120);
		expect(row.visible_at).toBeLessThanOrEqual(before + 122);
	});

	test("still dead-letters a delayed retry on the last attempt", async () => {
		vi.spyOn(globalThis, "fetch").mockImplementation(
			async () =>
				new Response(
					JSON.stringify({
						success: false,
						error: "later",
						retryDelayMs: 1000,
					}),
					{ status: 500 },
				),
		);
		const processor = createQueueProcessor(db, { TASKS: "tasks" }, WORKER_URL);
		const id = await send({ n: 1 });

		for (let attempt = 1; attempt <= QUEUE_MAX_ATTEMPTS; attempt++) {
			makeVisible(db, id);
			await processor.processOnce();
		}

		expect(readMessage(db, id)).toMatchObject({
			status: "dead_letter",
			attempt: QUEUE_MAX_ATTEMPTS,
			last_error: "later",
		});
	});

	test("dead-letters right away when a handler asks for it", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(
			async () =>
				new Response(
					JSON.stringify({
						success: false,
						error: "Invalid order",
						deadLetter: true,
					}),
					{ status: 500 },
				),
		);
		const processor = createQueueProcessor(db, { TASKS: "tasks" }, WORKER_URL);
		const id = await send({ n: 1 });

		await processor.processOnce();
		makeVisible(db, id);
		await processor.processOnce();

		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(readMessage(db, id)).toMatchObject({
			status: "dead_letter",
			attempt: 1,
			last_error: "Invalid order",
			delivery_id: null,
		});
		warn.mockRestore();
	});

	test("applies a consumer's requested delay and dead-letter on retry", async () => {
		const first = await send({ n: 1 });
		const second = await send({ n: 2 });
		const { messages } = await post<{
			messages: Array<{ id: string; deliveryId: string }>;
		}>(app, "/queue/receive", { queueName: "tasks" });
		const delivery = (id: string) =>
			messages.find((message) => message.id === id)?.deliveryId;

		const before = Math.floor(Date.now() / 1000);
		const delayed = await post<{ outcome: string }>(app, "/queue/retry", {
			messageId: first,
			deliveryId: delivery(first),
			error: "later",
			retryDelayMs: 30_000,
		});
		const deadLettered = await post<{ outcome: string }>(app, "/queue/retry", {
			messageId: second,
			deliveryId: delivery(second),
			error: "bad",
			deadLetter: true,
		});

		expect(delayed.outcome).toBe("retry");
		expect(readMessage(db, first).visible_at).toBeGreaterThanOrEqual(
			before + 30,
		);
		expect(readMessage(db, first).visible_at).toBeLessThanOrEqual(before + 32);
		expect(deadLettered.outcome).toBe("dead_letter");
		expect(readMessage(db, second)).toMatchObject({
			status: "dead_letter",
			last_error: "bad",
		});
	});

	test("rejects a retry for a stale delivery", async () => {
		const id = await send({ n: 1 });
		const response = await app.request("/queue/retry", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ messageId: id, deliveryId: "stale" }),
		});

		expect(response.status).toBe(404);
		expect(readMessage(db, id).status).toBe("pending");
	});
});

describe("applyEmulatorSchema", () => {
	test("adds last_error to a queue table created by an older emulator", () => {
		const db = openDatabase(":memory:");
		db.exec(`
			CREATE TABLE queue_messages (
				id TEXT PRIMARY KEY,
				queue_name TEXT NOT NULL,
				payload TEXT NOT NULL,
				status TEXT DEFAULT 'pending',
				attempt INTEGER DEFAULT 0,
				delivery_id TEXT,
				visible_at INTEGER NOT NULL,
				created_at INTEGER DEFAULT (strftime('%s', 'now')),
				updated_at INTEGER DEFAULT (strftime('%s', 'now'))
			);
		`);

		applyEmulatorSchema(db);

		const columns = db
			.prepare(`PRAGMA table_info("queue_messages")`)
			.all() as Array<{ name: string }>;
		expect(columns.map((column) => column.name)).toContain("last_error");
		db.close();
	});
});

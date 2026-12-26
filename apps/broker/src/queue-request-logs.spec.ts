import { Hono } from "hono";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
	vi,
} from "vitest";

import {
	closeDatabase,
	db,
	eq,
	MessageStatus,
	RequestLogs,
	sql,
	tables,
} from "@meetploy/db";
import { createDiagnosticMiddleware } from "@meetploy/instrumentation";
import { requestLogMode } from "@meetploy/logger";

import {
	claimPendingQueueMessages,
	pollQueueMessages,
} from "./queue-polling.js";
import {
	callAs,
	exactColumns,
	recordLines,
	type SeededProject,
	seedProject,
} from "./request-logs.test-helpers.js";
import { queueRoutes } from "./routes/queue.js";

// The poller claims every message it finds.
const database = await vi.hoisted(async () => {
	const { createThrowawayDatabase } = await import(
		"@meetploy/db/testing/throwaway-database"
	);
	return await createThrowawayDatabase();
});

const handler = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock("@meetploy/tools", async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	handlerInternalFetch: handler.fetch,
}));

const app = new Hono();
app.use("*", createDiagnosticMiddleware("broker"));
app.route("/queue", queueRoutes);

const MINUTE = 60_000;
const queueId = ({ projectId }: SeededProject) => `queue-of-${projectId}`;

let off: SeededProject;
let full: SeededProject;
let lines: string[];
let modes: string[];

async function send(
	project: SeededProject,
	options: { delaySeconds?: number } = {},
): Promise<string> {
	const { messageId } = await callAs<{ messageId: string }>(
		app,
		project,
		"/queue/send",
		{ queueId: queueId(project), payload: { order: 7 }, ...options },
	);
	return messageId;
}

async function message(id: string) {
	const row = await db.query.queueMessage.findFirst({ where: { id } });
	if (!row) {
		throw new Error("Message not found");
	}
	return row;
}

/** Polls and waits until the message has left the handler. */
async function poll(id: string) {
	await pollQueueMessages();
	return await vi.waitFor(async () => {
		const row = await message(id);
		expect(row.status).not.toBe(MessageStatus.PROCESSING);
		return row;
	});
}

/** Lets time pass for a message without waiting for it. */
async function pass(id: string, ms: number): Promise<void> {
	await db.execute(sql`
		update queue_message set
			visible_at = visible_at - make_interval(secs => ${ms / 1000}),
			updated_at = updated_at - make_interval(secs => ${ms / 1000})
		where id = ${id}`);
}

const fails = (body: object = {}) =>
	Response.json(
		{ success: false, error: "no stock", ...body },
		{ status: 500 },
	);

beforeAll(async () => {
	off = await seedProject(RequestLogs.OFF);
	full = await seedProject(RequestLogs.FULL);
	for (const project of [off, full]) {
		await db.insert(tables.queue).values({
			id: queueId(project),
			name: "orders",
			organizationId: project.organizationId,
			maxAttempts: 2,
		});
	}
	lines = recordLines();
});

beforeEach(async () => {
	await db.delete(tables.queueMessage);
	await db.delete(tables.queueMessageDelivery);
	await db.delete(tables.liveLog);
	handler.fetch.mockReset();
	handler.fetch.mockImplementation(async () => {
		// Lines and spans of a call depend on this.
		modes.push(requestLogMode());
		return Response.json({ success: true });
	});
	lines.length = 0;
	modes = [];
});

afterAll(async () => {
	vi.restoreAllMocks();
	await closeDatabase();
	await database.drop();
});

describe("a queue message of a project with request logs off", () => {
	test("has only its due time while it waits, and then none", async () => {
		const id = await send(off, { delaySeconds: 60 });
		const waiting = await message(id);
		expect(exactColumns(waiting)).toEqual(["visibleAt"]);
		expect(waiting.visibleAt.getTime()).toBeGreaterThan(Date.now() + 50_000);

		await pollQueueMessages();
		expect(handler.fetch).not.toHaveBeenCalled();

		await pass(id, MINUTE);
		const done = await poll(id);
		expect(done.status).toBe(MessageStatus.ACKNOWLEDGED);
		expect(done.acknowledgedAt).not.toBeNull();
		expect(exactColumns(done)).toEqual([]);
		// The app is told no more than what is stored.
		const [, , init] = handler.fetch.mock.calls[0] as [
			string,
			string,
			{ body: string },
		];
		expect(JSON.parse(init.body)).toEqual({
			payload: { order: 7 },
			attempt: 1,
			timestamp: waiting.createdAt.toISOString(),
		});
	});

	test("is stored the same way in a batch", async () => {
		const { messageIds } = await callAs<{ messageIds: string[] }>(
			app,
			off,
			"/queue/batch-send",
			{
				queueId: queueId(off),
				messages: [{ payload: 1 }, { payload: 2, delaySeconds: 60 }],
			},
		);
		expect(new Set(messageIds).size).toBe(2);
		for (const id of messageIds) {
			expect(exactColumns(await message(id))).toEqual(["visibleAt"]);
		}
	});

	test("keeps the time of the next attempt, but not when it is given up", async () => {
		handler.fetch.mockImplementation(async () => fails());
		const id = await send(off);
		const retried = await poll(id);
		expect(retried).toMatchObject({
			status: MessageStatus.PENDING,
			lastError: expect.stringContaining("no stock"),
		});
		expect(exactColumns(retried)).toEqual(["visibleAt"]);

		await pass(id, MINUTE);
		const givenUp = await poll(id);
		expect(givenUp.status).toBe(MessageStatus.DEAD_LETTER);
		expect(givenUp.deadLetteredAt).not.toBeNull();
		expect(exactColumns(givenUp)).toEqual([]);

		await vi.waitFor(async () => {
			const logged = await db.query.liveLog.findMany();
			expect(logged).toHaveLength(1);
			expect(JSON.stringify(logged)).not.toContain(id);
		});
	});

	test("has no exact time left after a broker that stopped in between", async () => {
		const id = await send(off);
		// Claimed, but no result ever arrives.
		expect(await claimPendingQueueMessages()).toHaveLength(1);
		await pass(id, 16 * MINUTE);
		await pollQueueMessages();
		expect(exactColumns(await message(id))).toEqual(["visibleAt"]);

		await pass(id, MINUTE);
		expect(await claimPendingQueueMessages()).toHaveLength(1);
		await pass(id, 16 * MINUTE);
		const givenUp = await poll(id);
		expect(givenUp.status).toBe(MessageStatus.DEAD_LETTER);
		expect(exactColumns(givenUp)).toEqual([]);
		expect(handler.fetch).not.toHaveBeenCalled();
	});

	test("is rounded if the setting is turned off while it waits", async () => {
		const project = { ...off, requestLogs: RequestLogs.FULL };
		const id = await send(project);
		expect(exactColumns(await message(id))).toContain("createdAt");
		// Its id is replaced when the stored data of the project is deleted.
		expect(exactColumns(await poll(id))).toEqual(["id"]);
	});

	test("is given up and rounded when its project or queue is gone", async () => {
		const ids = [await send(off), await send(off, { delaySeconds: 3600 })];
		await db
			.update(tables.queueMessage)
			.set({ sourceProjectId: "deleted-project" })
			.where(eq(tables.queueMessage.id, ids[0]));
		await db
			.update(tables.queueMessage)
			.set({ queueId: "deleted-queue", sourceProjectId: "deleted-project" })
			.where(eq(tables.queueMessage.id, ids[1]));
		for (const id of ids) {
			const row = await poll(id);
			expect(row.status).toBe(MessageStatus.DEAD_LETTER);
			expect(exactColumns(row)).toEqual([]);
		}
		expect(handler.fetch).not.toHaveBeenCalled();
	});

	test("is received by hand without an exact time of the delivery", async () => {
		const id = await send(off);
		await callAs(app, off, "/queue/receive", { queueId: queueId(off) });
		const [delivery] = await db.query.queueMessageDelivery.findMany();
		expect(delivery.messageId).toBe(id);
		expect(exactColumns(delivery)).toEqual([]);

		await callAs(app, off, "/queue/ack", {
			messageId: id,
			deliveryId: delivery.id,
		});
		expect(exactColumns(await message(id))).toEqual([]);
	});

	test("is not mentioned in what the broker writes down", async () => {
		await poll(await send(off));
		expect(lines).toEqual([]);
		expect(modes).toEqual(["off"]);

		handler.fetch.mockImplementation(async () => fails());
		const id = await send(off);
		await poll(id);
		await pass(id, MINUTE);
		await poll(id);
		handler.fetch.mockRejectedValue(new Error(`${off.deploymentHost} is down`));
		await poll(await send(off));
		const stopped = await send(off);
		await claimPendingQueueMessages();
		await pass(stopped, 16 * MINUTE);
		await pollQueueMessages();

		expect(lines.length).toBeGreaterThan(0);
		for (const line of lines) {
			for (const secret of [id, stopped, "jobs-", "no stock", "orders"]) {
				expect(line).not.toContain(secret);
			}
		}
	});
});

describe("a queue message of a project with request logs full", () => {
	test("is stored and logged as before", async () => {
		const before = Date.now();
		const id = await send(full);
		const waiting = await message(id);
		expect(exactColumns(waiting)).toEqual([
			"createdAt",
			"id",
			"updatedAt",
			"visibleAt",
		]);
		const done = await poll(id);
		expect(done.createdAt).toEqual(waiting.createdAt);
		// Until when the claim held it.
		expect(done.visibleAt.getTime()).toBeGreaterThan(before + 20_000);
		for (const time of [done.updatedAt, done.acknowledgedAt]) {
			expect(time?.getTime()).toBeGreaterThanOrEqual(before);
			expect(time?.getTime()).toBeLessThanOrEqual(Date.now());
		}
		expect(lines).toEqual([expect.stringContaining("Queue message processed")]);
		expect(lines[0]).toContain(id);
		expect(modes).toEqual(["full"]);
	});

	test("keeps the time of its failure", async () => {
		handler.fetch.mockImplementation(async () => fails({ deadLetter: true }));
		const before = Date.now();
		const row = await poll(await send(full));
		expect(row.status).toBe(MessageStatus.DEAD_LETTER);
		expect(row.deadLetteredAt?.getTime()).toBeGreaterThanOrEqual(before);
	});
});

test("the usage of a queue is the same, and has no exact time with request logs off", async () => {
	const usageOf = async (project: SeededProject) => {
		await db.delete(tables.queueUsageLog);
		await send(project);
		await callAs(app, project, "/queue/batch-send", {
			queueId: queueId(project),
			messages: [{ payload: 1 }, { payload: 2 }],
		});
		const rows = await db.query.queueUsageLog.findMany({
			where: { queueId: queueId(project) },
			orderBy: { messageCount: "asc" },
		});
		return {
			exact: rows.map(exactColumns),
			usage: rows.map(({ messageCount, price, metadata }) => ({
				messageCount,
				price,
				metadata,
			})),
		};
	};
	const [ofOff, ofFull] = [await usageOf(off), await usageOf(full)];
	expect(ofOff.exact).toEqual([[], []]);
	expect(ofFull.exact).toEqual([
		["createdAt", "id"],
		["createdAt", "id"],
	]);
	expect(ofOff.usage).toEqual(ofFull.usage);
	expect(ofOff.usage.map(({ messageCount }) => messageCount)).toEqual([1, 2]);
});

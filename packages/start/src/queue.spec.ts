import { describe, expect, it, vi } from "vitest";

import { ploy, z } from "./index.js";

import type { QueueHandlerFn } from "./types.js";
import type { ExecutionContext, QueueMessageEvent } from "@meetploy/types";

const ctx: ExecutionContext = {
	waitUntil: () => {},
	passThroughOnException: () => {},
};

function messageEvent(queueName: string): QueueMessageEvent {
	return {
		id: "msg_1",
		queueName,
		payload: { task: "resize" },
		attempt: 1,
		timestamp: new Date(0),
	};
}

const payload = z.object({ task: z.string() });

describe("queue message handler", () => {
	it("runs the handler registered under the queue name", async () => {
		const handler = vi.fn();
		const worker = ploy().queue("tasks", { payload }, handler).build();

		await worker.message?.(messageEvent("tasks"), {}, ctx);

		expect(handler).toHaveBeenCalledOnce();
		expect(handler.mock.calls[0]?.[0].message).toMatchObject({
			queueName: "tasks",
			payload: { task: "resize" },
		});
	});

	it("matches an upper-case binding-style name to its queue", async () => {
		const handler = vi.fn();
		const worker = ploy().queue("TASKS", { payload }, handler).build();

		await worker.message?.(messageEvent("tasks"), {}, ctx);

		expect(handler).toHaveBeenCalledOnce();
	});

	it("prefers an exact match over a case-insensitive one", async () => {
		const exact = vi.fn();
		const other = vi.fn();
		const worker = ploy()
			.queue("TASKS", { payload }, other)
			.queue("tasks", { payload }, exact)
			.build();

		await worker.message?.(messageEvent("tasks"), {}, ctx);

		expect(exact).toHaveBeenCalledOnce();
		expect(other).not.toHaveBeenCalled();
	});

	it("throws for an unmatched queue so the message is retried", async () => {
		const handler = vi.fn();
		const worker = ploy().queue("emails", { payload }, handler).build();

		await expect(
			worker.message?.(messageEvent("tasks"), {}, ctx),
		).rejects.toThrow(
			'No handler registered for queue "tasks" (registered: "emails")',
		);
		expect(handler).not.toHaveBeenCalled();
	});

	it("throws when several handlers differ only by case", async () => {
		const worker = ploy()
			.queue("Tasks", { payload }, vi.fn())
			.queue("TASKS", { payload }, vi.fn())
			.build();

		await expect(
			worker.message?.(messageEvent("tasks"), {}, ctx),
		).rejects.toThrow('Queue "tasks" matches several handlers');
	});
});

describe("queue handler control flow", () => {
	function attemptEvent(attempt: number): QueueMessageEvent {
		return { ...messageEvent("tasks"), attempt };
	}

	/** The delivery failure the handler threw, and the result attached to it. */
	async function thrownResult(
		handler: QueueHandlerFn<unknown, unknown, { task: string }>,
		attempt: number,
	): Promise<{ message: string; result: unknown }> {
		const worker = ploy()
			.queue("tasks", { payload, maxRetries: 3 }, handler)
			.build();
		const thrown: unknown = await Promise.resolve()
			.then(() => worker.message?.(attemptEvent(attempt), {}, ctx))
			.then(
				() => null,
				(error: unknown) => error,
			);
		expect(thrown).toBeInstanceOf(Error);
		const error = thrown as Error & Record<symbol, unknown>;
		return {
			message: error.message,
			result: error[Symbol.for("ploy.queue.result")],
		};
	}

	it("fails the delivery on ctx.retry() before maxRetries with its delay", async () => {
		await expect(
			thrownResult((queueCtx) => {
				queueCtx.retry(5000);
			}, 2),
		).resolves.toEqual({
			message: "Retry requested (attempt 2/3)",
			result: {
				action: "retry",
				delayMs: 5000,
				reason: "Retry requested (attempt 2/3)",
			},
		});
	});

	it("fails the delivery on ctx.retry() without a delay", async () => {
		await expect(
			thrownResult((queueCtx) => {
				queueCtx.retry();
			}, 1),
		).resolves.toEqual({
			message: "Retry requested (attempt 1/3)",
			result: {
				action: "retry",
				delayMs: undefined,
				reason: "Retry requested (attempt 1/3)",
			},
		});
	});

	it("acknowledges on ctx.retry() once maxRetries is reached", async () => {
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		const worker = ploy()
			.queue("tasks", { payload, maxRetries: 3 }, (queueCtx) => {
				queueCtx.retry();
			})
			.build();

		await expect(
			worker.message?.(attemptEvent(3), {}, ctx),
		).resolves.toBeUndefined();
		expect(error).toHaveBeenCalledWith(
			"Max retries (3) exceeded for message msg_1",
		);
		error.mockRestore();
	});

	it("dead-letters on ctx.deadLetter(), ignoring a later error", async () => {
		await expect(
			thrownResult((queueCtx) => {
				queueCtx.deadLetter("Invalid payload");
				throw new Error("ignored after deadLetter");
			}, 1),
		).resolves.toEqual({
			message: "Invalid payload",
			result: { action: "deadLetter", reason: "Invalid payload" },
		});
	});

	it("dead-letters on ctx.deadLetter() without a reason", async () => {
		await expect(
			thrownResult((queueCtx) => {
				queueCtx.deadLetter();
			}, 1),
		).resolves.toEqual({
			message: "Dead-lettered by the queue handler",
			result: {
				action: "deadLetter",
				reason: "Dead-lettered by the queue handler",
			},
		});
	});

	it("prefers ctx.deadLetter() over ctx.retry()", async () => {
		const { result } = await thrownResult((queueCtx) => {
			queueCtx.retry(1000);
			queueCtx.deadLetter("give up");
		}, 1);
		expect(result).toEqual({ action: "deadLetter", reason: "give up" });
	});

	it("propagates a thrown error so the message is retried", async () => {
		const worker = ploy()
			.queue("tasks", { payload }, () => {
				throw new Error("upstream down");
			})
			.build();

		await expect(worker.message?.(attemptEvent(1), {}, ctx)).rejects.toThrow(
			"upstream down",
		);
	});
});

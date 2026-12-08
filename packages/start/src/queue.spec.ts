import { describe, expect, it, vi } from "vitest";

import { ploy, z } from "./index.js";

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

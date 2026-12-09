import { runInNewContext } from "node:vm";

import { describe, expect, test } from "vitest";

import {
	QUEUE_MAX_RETRY_DELAY_MS,
	queueMessageFailureBody,
	readQueueDelivery,
} from "./queue-delivery.js";

function json(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status });
}

describe("readQueueDelivery", () => {
	test("accepts a 2xx JSON body with success true", async () => {
		await expect(
			readQueueDelivery(json({ success: true })),
		).resolves.toBeNull();
	});

	test("reports a non-2xx status with its body", async () => {
		await expect(
			readQueueDelivery(new Response("boom", { status: 500 })),
		).resolves.toEqual({ error: "Handler returned 500: boom" });
	});

	test("keeps the raw body of a non-2xx failure from an older worker", async () => {
		const body = { success: false, error: "Error: upstream down" };
		await expect(readQueueDelivery(json(body, 500))).resolves.toEqual({
			error: `Handler returned 500: ${JSON.stringify(body)}`,
		});
	});

	test("reports the error of a 2xx body with success false", async () => {
		await expect(
			readQueueDelivery(json({ success: false, error: "rejected" })),
		).resolves.toEqual({ error: "rejected" });
	});

	test("treats a 2xx body that is not JSON as a failure, like production", async () => {
		const failure = await readQueueDelivery(
			new Response("<html>fallthrough</html>"),
		);
		expect(failure?.error).toMatch(/^Handler returned an invalid response: /);
	});

	test("treats a 2xx JSON body without success as a failure, like production", async () => {
		await expect(readQueueDelivery(json({ ok: true }))).resolves.toEqual({
			error: "Message processing failed",
		});
		await expect(readQueueDelivery(json({ success: false }))).resolves.toEqual({
			error: "Message processing failed",
		});
	});

	test("reads a requested retry delay from a failure body of any status", async () => {
		for (const status of [200, 500]) {
			await expect(
				readQueueDelivery(
					json(
						{ success: false, error: "Retry requested", retryDelayMs: 5000 },
						status,
					),
				),
			).resolves.toEqual({ error: "Retry requested", retryDelayMs: 5000 });
		}
	});

	test("clamps a requested retry delay to the maximum and to zero", async () => {
		await expect(
			readQueueDelivery(
				json({ success: false, error: "later", retryDelayMs: 1e12 }, 500),
			),
		).resolves.toEqual({
			error: "later",
			retryDelayMs: QUEUE_MAX_RETRY_DELAY_MS,
		});
		await expect(
			readQueueDelivery(json({ success: false, retryDelayMs: -5 }, 500)),
		).resolves.toEqual({
			error: "Retry requested by the queue handler",
			retryDelayMs: 0,
		});
	});

	test("reads a dead-letter request with its reason", async () => {
		await expect(
			readQueueDelivery(
				json({ success: false, error: "Invalid order", deadLetter: true }, 500),
			),
		).resolves.toEqual({ error: "Invalid order", deadLetter: true });
	});

	test("ignores control fields on a success", async () => {
		await expect(
			readQueueDelivery(json({ success: true, deadLetter: true })),
		).resolves.toBeNull();
	});
});

describe("queueMessageFailureBody", () => {
	test("answers nothing for a plain return or a plain thrown error", () => {
		expect(queueMessageFailureBody(undefined, false)).toBeNull();
		expect(queueMessageFailureBody(new Error("boom"), true)).toBeNull();
		expect(queueMessageFailureBody("boom", true)).toBeNull();
	});

	test("answers a returned retry with its delay and reason", () => {
		expect(
			queueMessageFailureBody(
				{ action: "retry", delayMs: 5000, reason: "rate limited" },
				false,
			),
		).toEqual({ success: false, error: "rate limited", retryDelayMs: 5000 });
		expect(queueMessageFailureBody({ action: "retry" }, false)).toEqual({
			success: false,
			error: "Retry requested by the queue handler",
		});
	});

	test("answers a returned dead-letter", () => {
		expect(
			queueMessageFailureBody({ action: "deadLetter", reason: "bad" }, false),
		).toEqual({ success: false, error: "bad", deadLetter: true });
	});

	test("reads a result attached to a thrown error", () => {
		const error = new Error("bad");
		Object.defineProperty(error, Symbol.for("ploy.queue.result"), {
			value: { action: "deadLetter", reason: "bad" },
		});
		expect(queueMessageFailureBody(error, true)).toEqual({
			success: false,
			error: "bad",
			deadLetter: true,
		});
	});

	test("does not treat a thrown object shaped like a result as one", () => {
		expect(
			queueMessageFailureBody({ action: "deadLetter", reason: "x" }, true),
		).toBeNull();
	});

	test("stays self-contained so wrappers can embed its source", async () => {
		const embedded = runInNewContext(
			`(${queueMessageFailureBody.toString()})`,
		) as typeof queueMessageFailureBody;
		const body = embedded({ action: "retry", delayMs: 10 }, false);
		const failure = await readQueueDelivery(json(body, 500));
		expect(failure).toEqual({
			error: "Retry requested by the queue handler",
			retryDelayMs: 10,
		});
	});
});

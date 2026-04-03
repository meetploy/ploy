import { describe, expect, test } from "vitest";

import { buildQueueDeliveryPlan } from "./queue-batching.js";

function createMessage(
	id: string,
	options: {
		availableAtMs?: number;
		batchMaxItems?: number;
		batchMaxWaitMs?: number;
		deploymentHost?: string;
	} = {},
) {
	const now = Date.now();
	return {
		id,
		createdAt: new Date(now - 1000),
		availableAt: new Date(options.availableAtMs ?? now - 1000),
		attempt: 1,
		payload: { id },
		deploymentHost: options.deploymentHost ?? "queue.example.test",
		queueId: "queue_123",
		queueName: "tasks",
		sourceProjectId: "project_123",
		maxAttempts: 3,
		visibilityTimeoutSeconds: 30,
		batchMaxItems: options.batchMaxItems,
		batchMaxWaitMs: options.batchMaxWaitMs,
	};
}

describe("buildQueueDeliveryPlan", () => {
	test("delivers full batches and releases the remainder until timeout", () => {
		const now = new Date("2026-04-04T00:00:05.000Z");
		const messages = [
			createMessage("m1", {
				availableAtMs: now.getTime() - 1000,
				batchMaxItems: 2,
				batchMaxWaitMs: 10_000,
			}),
			createMessage("m2", {
				availableAtMs: now.getTime() - 900,
				batchMaxItems: 2,
				batchMaxWaitMs: 10_000,
			}),
			createMessage("m3", {
				availableAtMs: now.getTime() - 800,
				batchMaxItems: 2,
				batchMaxWaitMs: 10_000,
			}),
		];

		const plan = buildQueueDeliveryPlan(messages, now);

		expect(plan.deliveries).toHaveLength(1);
		expect(plan.deliveries[0]?.map((message) => message.id)).toEqual([
			"m1",
			"m2",
		]);
		expect(plan.release.map((message) => message.id)).toEqual(["m3"]);
	});

	test("delivers partial batches once the timeout is reached", () => {
		const now = new Date("2026-04-04T00:00:05.000Z");
		const messages = [
			createMessage("m1", {
				availableAtMs: now.getTime() - 5000,
				batchMaxItems: 5,
				batchMaxWaitMs: 3000,
			}),
			createMessage("m2", {
				availableAtMs: now.getTime() - 4500,
				batchMaxItems: 5,
				batchMaxWaitMs: 3000,
			}),
		];

		const plan = buildQueueDeliveryPlan(messages, now);

		expect(plan.deliveries).toHaveLength(1);
		expect(plan.deliveries[0]?.map((message) => message.id)).toEqual([
			"m1",
			"m2",
		]);
		expect(plan.release).toHaveLength(0);
	});

	test("keeps single-message delivery when batching is not configured", () => {
		const now = new Date("2026-04-04T00:00:05.000Z");
		const messages = [createMessage("m1"), createMessage("m2")];

		const plan = buildQueueDeliveryPlan(messages, now);

		expect(plan.deliveries).toHaveLength(2);
		expect(plan.deliveries[0]?.map((message) => message.id)).toEqual(["m1"]);
		expect(plan.deliveries[1]?.map((message) => message.id)).toEqual(["m2"]);
		expect(plan.release).toHaveLength(0);
	});
});

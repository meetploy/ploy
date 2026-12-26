import { beforeEach, describe, expect, it, vi } from "vitest";

import { persistAIUsage, recordAIUsage } from "./ai-usage.js";

import type { AIUsageEvent } from "@meetploy/shared";

const mocks = vi.hoisted(() => ({
	publish: vi.fn(),
	transaction: vi.fn(),
	warn: vi.fn(),
	error: vi.fn(),
}));
vi.mock("@meetploy/cache", () => ({ publishAIUsage: mocks.publish }));
vi.mock("@meetploy/logger", async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	logger: { warn: mocks.warn, error: mocks.error },
}));
vi.mock("@meetploy/db", () => ({
	withStatementTimeout: (_timeout: number, fn: unknown) =>
		mocks.transaction(fn),
	InternalUsageKind: { AI_GATEWAY: "ai_gateway" },
	LiveLogKind: { AI: "ai" },
	LiveLogLevel: { INFO: "info" },
	sql: vi.fn(),
	tables: { internalUsageLog: { id: "id" }, liveLog: {} },
}));

const event: AIUsageEvent = {
	id: "request",
	createdAt: new Date().toISOString(),
	projectId: "project",
	organizationId: "organization",
	route: "/v1/messages",
	method: "POST",
	status: 200,
	durationMs: 10,
	outcome: "completed",
	meteringOutcome: "priced",
	finalUsageMissing: false,
	model: "model",
	provider: null,
	inputTokens: 1,
	outputTokens: 1,
	cost: "0.1",
	costStatus: "known",
};
beforeEach(() => {
	vi.resetAllMocks();
	mocks.publish.mockResolvedValue(undefined);
	mocks.transaction.mockResolvedValue(undefined);
});

describe("AI usage durability", () => {
	it("queues a stable event without a DB call", async () => {
		await recordAIUsage(event);
		expect(mocks.publish).toHaveBeenCalledWith(event);
		expect(mocks.transaction).not.toHaveBeenCalled();
	});
	it("falls back to the same idempotent DB transaction on queue failure", async () => {
		mocks.publish.mockRejectedValue(new Error("sensitive transport detail"));
		await recordAIUsage(event);
		expect(mocks.transaction).toHaveBeenCalledOnce();
		expect(JSON.stringify(mocks.warn.mock.calls)).not.toContain("sensitive");
	});
	it("reports double failure without leaking database parameters or dropping the response", async () => {
		mocks.publish.mockRejectedValue(new Error("secret"));
		mocks.transaction.mockRejectedValue(new Error("secret SQL"));
		await expect(recordAIUsage(event)).resolves.toBeUndefined();
		expect(mocks.error).toHaveBeenCalledWith("AI usage persistence failed", {
			requestId: event.id,
		});
	});
	it("does not recreate a billed live log on redelivery", async () => {
		const insert = vi.fn(() => ({
			values: vi.fn(() => ({
				onConflictDoNothing: vi.fn(() => ({
					returning: vi.fn().mockResolvedValue([]),
				})),
			})),
		}));
		mocks.transaction.mockImplementation(async (callback) =>
			callback({ execute: vi.fn(), insert }),
		);
		await persistAIUsage({ ...event, deploymentId: "deployment" });
		expect(insert).toHaveBeenCalledOnce();
	});
});

it("persists authoritative tenant/task/grant metadata in billing and live logs", async () => {
	const values = vi.fn().mockReturnValue({
		onConflictDoNothing: () => ({
			returning: async () => [{ id: event.id }],
		}),
	});
	mocks.transaction.mockImplementation(async (callback) =>
		callback({ insert: () => ({ values }) }),
	);
	await persistAIUsage({
		...event,
		deploymentId: "deployment",
		tenantId: "tenant",
		taskId: "task",
		grantId: "grant",
	});
	expect(values).toHaveBeenCalledTimes(2);
	for (const [row] of values.mock.calls) {
		expect(row).toMatchObject({
			metadata: {
				tenantId: "tenant",
				taskId: "task",
				grantId: "grant",
				deploymentId: "deployment",
			},
		});
	}
});

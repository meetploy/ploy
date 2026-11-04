import { ResponseError, type BoatApi } from "@boatdev/sdk";
import { describe, expect, test, vi } from "vitest";

import { BoatRuntime } from "./boat-runtime.js";

import type { RuntimeDeletionReceipt } from "@meetploy/sandbox-core";

const handle = "bx_erasefixture";
const pending = () => ({
	id: "erase-operation",
	kind: "sandbox",
	targetId: handle,
	status: "pending",
	completedAt: null,
});
const completed = () => ({
	...pending(),
	status: "completed",
	completedAt: new Date(),
});
function eraseTests() {
	test("acceptance durably persists before any fallible erase-status request", async () => {
		let saved: RuntimeDeletionReceipt | undefined;
		const persist = vi.fn(async (receipt: RuntimeDeletionReceipt) => {
			saved = { ...receipt };
		});
		const poll = vi.fn(async () => {
			expect(saved).toMatchObject({
				provider: "boat",
				handle,
				operationId: "erase-operation",
				status: "pending",
			});
			throw new Error("transport");
		});
		const remove = vi.fn().mockResolvedValue({ operation: pending() });
		const runtime = new BoatRuntime({
			api: {
				deleteSandbox: remove,
				getDeletionOperation: poll,
			} as unknown as BoatApi,
		});
		await expect(
			runtime.destroyTracked(handle, undefined, persist),
		).rejects.toThrow("REVOCATION_INCOMPLETE");
		expect(saved?.status).toBe("pending");
		expect(remove).toHaveBeenCalledOnce();
		expect(persist).toHaveBeenCalledOnce();
	});
	test("blocked background data erasure remains pending, never a completed removal", async () => {
		const runtime = new BoatRuntime({
			api: {
				deleteSandbox: vi.fn().mockResolvedValue({ operation: pending() }),
				getDeletionOperation: vi.fn().mockResolvedValue({
					operation: {
						...pending(),
						status: "blocked",
						stage: "waiting_for_uploads",
					},
				}),
			} as unknown as BoatApi,
		});
		const result = await runtime.destroyTracked(
			handle,
			undefined,
			async () => {},
		);
		expect(result.status).toBe("pending");
		expect(result.completedAt).toBeUndefined();
	});
	test("a fresh runtime reconciles a saved operation without sending DELETE again", async () => {
		const remove = vi.fn();
		const poll = vi.fn().mockResolvedValue({ operation: completed() });
		const runtime = new BoatRuntime({
			api: {
				deleteSandbox: remove,
				getDeletionOperation: poll,
			} as unknown as BoatApi,
		});
		const previous: RuntimeDeletionReceipt = {
			provider: "boat",
			handle,
			operationId: "erase-operation",
			acceptedAt: Date.now(),
			status: "pending",
		};
		const persisted: RuntimeDeletionReceipt[] = [];
		const result = await runtime.destroyTracked(
			handle,
			previous,
			async (receipt) => {
				persisted.push({ ...receipt });
			},
		);
		expect(result.status).toBe("completed");
		expect(result.completedAt).toBeGreaterThan(0);
		expect(remove).not.toHaveBeenCalled();
		expect(poll).toHaveBeenCalledWith(
			{ operationId: "erase-operation" },
			expect.anything(),
		);
		expect(persisted).toEqual([result]);
	});
	test("sandbox DELETE404 without a recorded completed erase is still uncertainty", async () => {
		const poll = vi.fn(),
			persist = vi.fn();
		const runtime = new BoatRuntime({
			api: {
				deleteSandbox: vi
					.fn()
					.mockRejectedValue(
						new ResponseError(new Response(null, { status: 404 }), "not found"),
					),
				getDeletionOperation: poll,
			} as unknown as BoatApi,
		});
		await expect(
			runtime.destroyTracked(handle, undefined, persist),
		).rejects.toThrow("REVOCATION_INCOMPLETE");
		expect(poll).not.toHaveBeenCalled();
		expect(persist).not.toHaveBeenCalled();
	});
	test.each([
		{ id: "another-operation" },
		{ kind: "snapshot" },
		{ targetId: "bx_another" },
		{ completedAt: null },
		{ status: "unknown" },
	])(
		"mismatched/incomplete erase evidence cannot confirm data removal: %j",
		async (change) => {
			let saved: RuntimeDeletionReceipt | undefined;
			const runtime = new BoatRuntime({
				api: {
					deleteSandbox: vi.fn().mockResolvedValue({ operation: pending() }),
					getDeletionOperation: vi
						.fn()
						.mockResolvedValue({ operation: { ...completed(), ...change } }),
				} as unknown as BoatApi,
			});
			await expect(
				runtime.destroyTracked(handle, undefined, async (receipt) => {
					saved = { ...receipt };
				}),
			).rejects.toThrow("REVOCATION_INCOMPLETE");
			expect(saved?.status).toBe("pending");
		},
	);
	test("failed durable acceptance aborts before polling or claiming completion", async () => {
		const poll = vi.fn().mockResolvedValue({ operation: completed() });
		const runtime = new BoatRuntime({
			api: {
				deleteSandbox: vi.fn().mockResolvedValue({ operation: pending() }),
				getDeletionOperation: poll,
			} as unknown as BoatApi,
		});
		await expect(
			runtime.destroyTracked(handle, undefined, async () => {
				throw new Error("store down");
			}),
		).rejects.toThrow("store down");
		expect(poll).not.toHaveBeenCalled();
	});
	test("failed durable completion cannot return successful erasure", async () => {
		const runtime = new BoatRuntime({
			api: {
				deleteSandbox: vi.fn().mockResolvedValue({ operation: pending() }),
				getDeletionOperation: vi
					.fn()
					.mockResolvedValue({ operation: completed() }),
			} as unknown as BoatApi,
		});
		const saved: RuntimeDeletionReceipt[] = [];
		await expect(
			runtime.destroyTracked(handle, undefined, async (receipt) => {
				if (receipt.status === "completed") {
					throw new Error("completion store down");
				}
				saved.push({ ...receipt });
			}),
		).rejects.toThrow("completion store down");
		expect(saved).toHaveLength(1);
		expect(saved[0].status).toBe("pending");
	});
	test("a durable completed receipt is reusable only for the same provider and handle", async () => {
		const poll = vi.fn(),
			remove = vi.fn();
		const runtime = new BoatRuntime({
			api: {
				deleteSandbox: remove,
				getDeletionOperation: poll,
			} as unknown as BoatApi,
		});
		const receipt: RuntimeDeletionReceipt = {
			provider: "boat",
			handle,
			operationId: "erase-operation",
			acceptedAt: Date.now(),
			status: "completed",
			completedAt: Date.now(),
		};
		await expect(
			runtime.destroyTracked(handle, receipt, async () => {}),
		).resolves.toEqual(receipt);
		await expect(
			runtime.destroyTracked("bx_other", receipt, async () => {}),
		).rejects.toThrow("REVOCATION_INCOMPLETE");
		expect(remove).not.toHaveBeenCalled();
		expect(poll).not.toHaveBeenCalled();
	});
}
describe(
	"tracked provider storage erasure (deterministic SDK fixture)",
	eraseTests,
);

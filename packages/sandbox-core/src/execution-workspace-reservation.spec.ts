import { describe, expect, it, vi } from "vitest";

import { reserveWorkspaceRecovery } from "./execution-workspace-reservation.js";
import { executionWorkspaceReservationFixture } from "./testing/execution-workspace-reservation.fixture.js";

function reservationTests() {
	it.each(["owner", "legacy-fingerprint"])(
		"denies a changed immutable original %s before platform keys or Source I/O",
		async (kind) => {
			const f = executionWorkspaceReservationFixture(),
				descriptor = structuredClone(f.descriptor);
			if (kind === "owner") {
				descriptor.initial.actor.taskOwnerId = "different-owner";
			} else {
				descriptor.initial.original.storedLegacyCreateRequestHash = "f".repeat(
					64,
				);
			}
			await expect(
				reserveWorkspaceRecovery(descriptor, 1, f.options),
			).rejects.toThrow("EXECUTION_WORKSPACE_RESERVATION_UNAVAILABLE");
			expect(f.options.loadRequestSigner).not.toHaveBeenCalled();
			expect(f.transport).not.toHaveBeenCalled();
		},
	);
	it("persists V3 at NEW reservation birth after independently signed full Source subject proof", async () => {
		const f = executionWorkspaceReservationFixture();
		const receipt = await reserveWorkspaceRecovery(f.descriptor, 1, f.options),
			row = f.attempts.get(receipt.attemptId)!;
		expect(row.journal.recoveryAdmissionV3).toEqual(f.descriptor);
		expect(row.binding.source).toEqual(f.derived.subject);
		expect(row.binding.source.contentHash).toBe(
			f.descriptor.workspaceContentHash,
		);
		expect(row.providerHandle).toBeNull();
		expect(row.status).toBe("reserved");
		expect(f.parent.currentAttemptId).toBe(row.id);
		expect(f.parent.casRevision).toBe(2);
		expect(receipt.runtimeAvailable).toBe(false);
		expect(receipt.metadataOnly).toBe(true);
		expect(f.transport).toHaveBeenCalledTimes(1);
	});
	it("serializes raced births into one new immutable row", async () => {
		const f = executionWorkspaceReservationFixture();
		const results = await Promise.allSettled([
			reserveWorkspaceRecovery(f.descriptor, 1, f.options),
			reserveWorkspaceRecovery(f.descriptor, 1, f.options),
		]);
		expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
		expect(f.attempts.size).toBe(2);
	});
	it("caller metadata cannot substitute a different captured digest for actual Source proof", async () => {
		const f = executionWorkspaceReservationFixture();
		await expect(
			reserveWorkspaceRecovery(
				{ ...f.descriptor, workspaceContentHash: "f".repeat(64) },
				1,
				f.options,
			),
		).rejects.toThrow("EXECUTION_WORKSPACE_RESERVATION_UNAVAILABLE");
		expect(f.options.store.reserveNext).not.toHaveBeenCalled();
	});
	it.each(["funding", "erase", "cas", "closed"])(
		"denies actual %s mismatch without provider fallthrough",
		async (kind) => {
			const f = executionWorkspaceReservationFixture();
			if (kind === "funding") {
				f.setFunded(false);
			}
			if (kind === "erase") {
				f.previous.journal.slots.erase!.receiptId = "wrong";
			}
			if (kind === "cas") {
				f.parent.casRevision++;
			}
			if (kind === "closed") {
				f.parent.status = "closed";
			}
			await expect(
				reserveWorkspaceRecovery(f.descriptor, 1, f.options),
			).rejects.toThrow("EXECUTION_WORKSPACE_RESERVATION_UNAVAILABLE");
			expect(f.options.store.reserveNext).not.toHaveBeenCalled();
		},
	);
	it.each(["source", "birth"])(
		"denies original deadline expiry during %s before commit",
		async (where) => {
			const f = executionWorkspaceReservationFixture();
			if (where === "source") {
				f.hooks.afterProof = () => f.advance(30000);
			} else {
				f.hooks.beforeBirth = () => f.advance(30000);
			}
			await expect(
				reserveWorkspaceRecovery(f.descriptor, 1, f.options),
			).rejects.toThrow("EXECUTION_WORKSPACE_RESERVATION_UNAVAILABLE");
			expect(f.attempts.size).toBe(1);
			expect(f.parent.casRevision).toBe(1);
		},
	);
	it("denies lost lock after Source response before any reservation write", async () => {
		const f = executionWorkspaceReservationFixture();
		f.hooks.afterProof = f.loseLock;
		await expect(
			reserveWorkspaceRecovery(f.descriptor, 1, f.options),
		).rejects.toThrow("EXECUTION_WORKSPACE_RESERVATION_UNAVAILABLE");
		expect(f.options.store.reserveNext).not.toHaveBeenCalled();
	});
	it("does not replay an ambiguously acknowledged reservation", async () => {
		const f = executionWorkspaceReservationFixture(),
			reserve = f.options.store.reserveNext;
		f.options.store.reserveNext = vi.fn(
			async (...args: Parameters<typeof reserve>) => {
				await reserve(...args);
				throw new Error("SYNTHETIC lost commit ACK");
			},
		);
		await expect(
			reserveWorkspaceRecovery(f.descriptor, 1, f.options),
		).rejects.toThrow("EXECUTION_WORKSPACE_RESERVATION_UNAVAILABLE");
		expect(f.attempts.size).toBe(2);
		await expect(
			reserveWorkspaceRecovery(f.descriptor, 1, f.options),
		).rejects.toThrow("EXECUTION_WORKSPACE_RESERVATION_UNAVAILABLE");
		expect(f.options.store.reserveNext).toHaveBeenCalledTimes(1);
	});
}
describe(
	"private fresh V3 reservation metadata, no provider create or Root permission",
	reservationTests,
);

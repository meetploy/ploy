import { describe, expect, it, vi } from "vitest";

import {
	executionCanonicalHash,
	executionSignedBytes,
} from "./execution-authority.js";
import { OwnedExecutionControlClaimReceiver } from "./execution-control-owned.js";
import { claimExecutionControl } from "./execution-control-receiver.js";
import { executionControlReceiverFixture } from "./testing/execution-control-receiver.fixture.js";

describe("PRIVATE generic Core birth capture, NOT Host authority", () => {
	it("captures only an authenticated fresh commit after lock release and keeps the old wire unchanged", async () => {
		const f = executionControlReceiverFixture(),
			receiver = new OwnedExecutionControlClaimReceiver(f.options),
			token = await receiver.claim(f.request);
		expect(f.active()).toBe(false);
		expect(Object.keys(token)).toEqual([]);
		const b = receiver.take(token);
		expect(b.receipt).toEqual({
			claimId: b.claim.id,
			allocationId: f.scope.allocationId,
			attemptId: f.attempt().id,
			claimCasRevision: f.request.assertion.pin.attemptCasRevision + 1,
			requestHash: f.request.assertion.requestHash,
			runtimeAvailable: false,
		});
		expect(b.claim.executionAssertionHash).toBe(
			executionCanonicalHash(
				"execution-control-assertion",
				f.request.assertion,
			),
		);
		expect(b.request).toEqual(f.request);
		expect(b.request.body).toEqual(f.sourceBusiness.body);
		expect(b.sourcePlan.businessBody).toEqual(f.sourceBusiness);
		expect(b.before.casRevision + 1).toBe(b.after.casRevision);
		expect(b.after).toEqual(f.attempt());
		expect(Object.isFrozen(b)).toBe(true);
		expect(Object.isFrozen(b.request.assertion.pin.subject)).toBe(true);
		expect(Object.isFrozen(b.sourcePlan.businessBody)).toBe(true);
		expect(() => receiver.take(token)).toThrow();
		expect(JSON.stringify(b)).not.toContain("PRIVATE KEY");
	});
	it("wire-only calls still return exactly the original six-field receipt", async () => {
		const f = executionControlReceiverFixture(),
			receipt = await claimExecutionControl(f.request, f.options);
		expect(Object.keys(receipt).sort()).toEqual(
			[
				"allocationId",
				"attemptId",
				"claimCasRevision",
				"claimId",
				"requestHash",
				"runtimeAvailable",
			].sort(),
		);
	});
	it("serialized, foreign and closed markers cannot recover a captured birth", async () => {
		const f = executionControlReceiverFixture(),
			owner = new OwnedExecutionControlClaimReceiver(f.options),
			other = new OwnedExecutionControlClaimReceiver(f.options),
			token = await owner.claim(f.request);
		expect(() => owner.take(JSON.parse(JSON.stringify(token)))).toThrow();
		expect(() => other.take(token)).toThrow();
		owner.close(token);
		expect(() => owner.take(token)).toThrow();
	});
	it("an expired take consumes the marker even when a test clock later rolls back", async () => {
		const f = executionControlReceiverFixture(),
			r = new OwnedExecutionControlClaimReceiver(f.options),
			token = await r.claim(f.request);
		f.advance(250);
		expect(() => r.take(token)).toThrow();
		f.advance(-250);
		expect(() => r.take(token)).toThrow();
	});
	it.each(["proof", "plan"] as const)(
		"retains a shorter %s window for take",
		async (kind) => {
			const f = executionControlReceiverFixture();
			if (kind === "proof") {
				f.hooks.proofLifetimeMs = 50;
			} else {
				f.hooks.planLifetimeMs = 50;
			}
			const r = new OwnedExecutionControlClaimReceiver(f.options),
				token = await r.claim(f.request);
			f.advance(50);
			expect(() => r.take(token)).toThrow();
		},
	);
	it.each(["proof", "plan"] as const)(
		"rejects shorter %s monotonic expiry despite a frozen live wall before commit",
		async (kind) => {
			const f = executionControlReceiverFixture();
			let mono = 0;
			f.options.monotonic = () => mono;
			if (kind === "proof") {
				f.hooks.proofLifetimeMs = 50;
			} else {
				f.hooks.planLifetimeMs = 50;
			}
			f.hooks.afterPlan = () => {
				mono = 50;
			};
			await expect(
				new OwnedExecutionControlClaimReceiver(f.options).claim(f.request),
			).rejects.toThrow();
			expect(f.options.store.updateAttempt).not.toHaveBeenCalled();
		},
	);
	it("a correctly parsed return after lost COMMIT acknowledgement never mints a marker or replays", async () => {
		const f = executionControlReceiverFixture(),
			lock = f.options.store.withAllocationLock.bind(f.options.store);
		f.options.store.withAllocationLock = async (scope, run) => {
			await lock(scope, run);
			throw Error("PUBLIC-SYNTHETIC-COMMIT-ACK-LOST");
		};
		const r = new OwnedExecutionControlClaimReceiver(f.options);
		await expect(r.claim(f.request)).rejects.toThrow();
		expect(f.attempt().journal.controlClaims).toHaveLength(1);
		await expect(r.claim(f.request)).rejects.toThrow();
		expect(f.options.store.updateAttempt).toHaveBeenCalledTimes(1);
	});
	it("post-release source-window expiry prevents a marker even after a successful memory CAS", async () => {
		const f = executionControlReceiverFixture(),
			lock = f.options.store.withAllocationLock.bind(f.options.store);
		f.options.store.withAllocationLock = async (scope, run) => {
			const result = await lock(scope, run);
			f.advance(250);
			return result;
		};
		await expect(
			new OwnedExecutionControlClaimReceiver(f.options).claim(f.request),
		).rejects.toThrow();
		expect(f.attempt().journal.controlClaims).toHaveLength(1);
	});
	it("a forged store return without the authenticated callback cannot mint a marker", async () => {
		const f = executionControlReceiverFixture();
		f.options.store.withAllocationLock = vi.fn(async () => ({
			claimId: "fake",
			allocationId: f.scope.allocationId,
			attemptId: f.attempt().id,
			claimCasRevision: 4,
			requestHash: f.request.assertion.requestHash,
			runtimeAvailable: false,
		})) as typeof f.options.store.withAllocationLock;
		await expect(
			new OwnedExecutionControlClaimReceiver(f.options).claim(f.request),
		).rejects.toThrow();
		expect(f.options.store.updateAttempt).not.toHaveBeenCalled();
	});
	it("concurrent duplicate calls produce at most one fresh process-private marker", async () => {
		const f = executionControlReceiverFixture(),
			r = new OwnedExecutionControlClaimReceiver(f.options),
			results = await Promise.allSettled([
				r.claim(f.request),
				r.claim(f.request),
			]);
		expect(results.filter((x) => x.status === "fulfilled")).toHaveLength(1);
		expect(f.options.store.updateAttempt).toHaveBeenCalledTimes(1);
	});
	it("captured original JSON cannot drift when the request object is subsequently changed", async () => {
		const f = executionControlReceiverFixture(),
			original = executionSignedBytes(f.request),
			r = new OwnedExecutionControlClaimReceiver(f.options),
			token = await r.claim(f.request);
		f.request.assertion.nonce = "A".repeat(43);
		expect(executionSignedBytes(r.take(token).request).equals(original)).toBe(
			true,
		);
	});
});
async function shorterProofInterruptsOwnedBirth() {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	const f = executionControlReceiverFixture(),
		transport = f.options.transport!;
	f.hooks.proofLifetimeMs = 50;
	let waiting = false;
	f.options.transport = async (...args) => {
		if (String(args[0]).endsWith("/control-plan")) {
			waiting = true;
			return await new Promise<Response>(() => {});
		}
		return await transport(...args);
	};
	try {
		let outcome = "pending";
		const operation = new OwnedExecutionControlClaimReceiver(f.options)
			.claim(f.request)
			.then(
				() => {
					outcome = "resolved";
				},
				() => {
					outcome = "rejected";
				},
			);
		for (let i = 0; i < 1000 && !waiting; i++) {
			await Promise.resolve();
		}
		expect(waiting).toBe(true);
		f.advance(49);
		await vi.advanceTimersByTimeAsync(49);
		expect(outcome).toBe("pending");
		f.advance(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(outcome).toBe("rejected");
		await operation;
		expect(f.options.store.updateAttempt).not.toHaveBeenCalled();
	} finally {
		vi.useRealTimers();
	}
}
it(
	"owned capture cannot wait beyond a shorter original Source proof while plan IO hangs",
	shorterProofInterruptsOwnedBirth,
);

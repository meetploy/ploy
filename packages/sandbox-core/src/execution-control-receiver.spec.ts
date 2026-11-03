import { afterEach, describe, expect, it, vi } from "vitest";

import { executionCanonicalHash } from "./execution-authority.js";
import { claimExecutionControl } from "./execution-control-receiver.js";
import { signExecutionControlRequest } from "./execution-control.js";
import { executionControlReceiverFixture } from "./testing/execution-control-receiver.fixture.js";
import { syntheticRootCustody } from "./testing/execution-root-custody.fixture.js";

function receiverTests() {
	it.each([
		"bootstrap-pinned",
		"transfer-chunk",
		"restore",
		"install-current-auth",
		"start-restored",
	] as const)(
		"binds %s intent to its exact fixed action and prior stage",
		async (action) => {
			const f = executionControlReceiverFixture(action);
			await claimExecutionControl(f.request, f.options);
			expect(f.attempt().journal.controlClaims?.[0].action).toBe(action);
			if (action === "transfer-chunk") {
				expect(f.attempt().journal.controlClaims?.[0].chunk?.index).toBe(0);
				expect(f.attempt().journal.chunks).toHaveLength(0);
			}
		},
	);
	it.each(["plan", "resource"])(
		"does not extend a shorter %s proof expiry to the common 250ms window",
		async (kind) => {
			const f = executionControlReceiverFixture();
			if (kind === "plan") {
				f.hooks.planLifetimeMs = 50;
			} else {
				f.hooks.proofLifetimeMs = 50;
			}
			f.hooks.afterPlan = () => f.advance(50);
			await expect(claimExecutionControl(f.request, f.options)).rejects.toThrow(
				"EXECUTION_CONTROL_CLAIM_UNAVAILABLE",
			);
			expect(f.options.store.updateAttempt).not.toHaveBeenCalled();
		},
	);
	it.each(["held", "parent-cas", "attempt-cas"])(
		"rechecks actual %s after Source and before claim CAS",
		async (kind) => {
			const f = executionControlReceiverFixture();
			f.hooks.afterPlan = () => {
				if (kind === "held") {
					f.allocation.status = "held";
				} else if (kind === "parent-cas") {
					f.allocation.casRevision++;
				} else {
					f.attempt().casRevision++;
				}
			};
			await expect(claimExecutionControl(f.request, f.options)).rejects.toThrow(
				"EXECUTION_CONTROL_CLAIM_UNAVAILABLE",
			);
			expect(f.options.store.updateAttempt).not.toHaveBeenCalled();
		},
	);
	afterEach(() => vi.useRealTimers());
	it("authenticates independently resolved Source business intent then persists exactly one scoped claim and releases its lock", async () => {
		const f = executionControlReceiverFixture(),
			receipt = await claimExecutionControl(
				JSON.stringify(f.request),
				f.options,
			);
		expect(receipt.runtimeAvailable).toBe(false);
		expect(receipt.claimCasRevision).toBe(
			f.request.assertion.pin.attemptCasRevision + 1,
		);
		expect(f.attempt().journal.controlClaims).toHaveLength(1);
		expect(f.attempt().journal.controlClaims?.[0].state).toBe("intent");
		expect(f.attempt().journal.slots["application-bootstrap"]?.state).toBe(
			"intent",
		);
		expect(f.allocation.status).toBe("held");
		expect(f.active()).toBe(false);
		expect(f.options.store.updateAttempt).toHaveBeenCalledTimes(1);
		expect(f.transport).toHaveBeenCalledTimes(2);
	});
	it("never replays an existing intent, including concurrent identical sends", async () => {
		const f = executionControlReceiverFixture();
		const results = await Promise.allSettled([
			claimExecutionControl(f.request, f.options),
			claimExecutionControl(f.request, f.options),
		]);
		expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
		expect(f.options.store.updateAttempt).toHaveBeenCalledTimes(1);
		expect(f.attempt().journal.controlClaims).toHaveLength(1);
	});
	it("rejects a correctly signed caller body that differs from independent Source intent", async () => {
		const f = executionControlReceiverFixture(),
			request = signExecutionControlRequest(
				{
					...f.requestInput,
					body: {
						bootstrapSha256: "f".repeat(64),
						applicationRuntimeSha256: f.request.runtimeSha256,
					},
				},
				f.backendPrivateKey,
			);
		await expect(claimExecutionControl(request, f.options)).rejects.toThrow(
			"EXECUTION_CONTROL_CLAIM_UNAVAILABLE",
		);
		expect(f.options.store.updateAttempt).not.toHaveBeenCalled();
	});
	it("rejects a bad outer signature before private key load or Source lookup", async () => {
		const f = executionControlReceiverFixture();
		await expect(
			claimExecutionControl(
				{
					...f.request,
					assertion: { ...f.request.assertion, signature: "A".repeat(86) },
				},
				f.options,
			),
		).rejects.toThrow("EXECUTION_CONTROL_CLAIM_UNAVAILABLE");
		expect(f.options.loadRequestSigner).not.toHaveBeenCalled();
		expect(f.transport).not.toHaveBeenCalled();
		expect(f.options.store.updateAttempt).not.toHaveBeenCalled();
	});
	it.each(["proof", "plan", "write"])(
		"checks original 250ms Source read window after %s",
		async (phase) => {
			const f = executionControlReceiverFixture();
			if (phase === "proof") {
				f.hooks.afterProof = () => f.advance(250);
			}
			if (phase === "plan") {
				f.hooks.afterPlan = () => f.advance(250);
			}
			if (phase === "write") {
				f.hooks.beforeWrite = () => f.advance(250);
			}
			await expect(claimExecutionControl(f.request, f.options)).rejects.toThrow(
				"EXECUTION_CONTROL_CLAIM_UNAVAILABLE",
			);
			expect(f.attempt().journal.controlClaims).toBeUndefined();
		},
	);
	it("rejects stale signed pre-claim CAS instead of inventing its successor", async () => {
		const f = executionControlReceiverFixture(),
			input = structuredClone(f.requestInput);
		input.assertion.pin.attemptCasRevision--;
		await expect(
			claimExecutionControl(
				signExecutionControlRequest(input, f.backendPrivateKey),
				f.options,
			),
		).rejects.toThrow("EXECUTION_CONTROL_CLAIM_UNAVAILABLE");
		expect(f.options.store.updateAttempt).not.toHaveBeenCalled();
	});
	it("rejects lost allocation lock after Source proof before plan or write", async () => {
		const f = executionControlReceiverFixture();
		f.hooks.afterProof = f.loseLock;
		await expect(claimExecutionControl(f.request, f.options)).rejects.toThrow(
			"EXECUTION_CONTROL_CLAIM_UNAVAILABLE",
		);
		expect(f.transport).toHaveBeenCalledTimes(1);
		expect(f.options.store.updateAttempt).not.toHaveBeenCalled();
	});
	it("persists uncertain custody when commit acknowledgement is lost, and never retries", async () => {
		const f = executionControlReceiverFixture(),
			update = f.options.store.updateAttempt;
		f.options.store.updateAttempt = vi.fn(
			async (...args: Parameters<typeof update>) => {
				await update(...args);
				throw new Error("PUBLIC synthetic lost commit ACK");
			},
		);
		await expect(claimExecutionControl(f.request, f.options)).rejects.toThrow(
			"EXECUTION_CONTROL_CLAIM_UNAVAILABLE",
		);
		expect(f.attempt().journal.controlClaims).toHaveLength(1);
		await expect(claimExecutionControl(f.request, f.options)).rejects.toThrow(
			"EXECUTION_CONTROL_CLAIM_UNAVAILABLE",
		);
		expect(f.options.store.updateAttempt).toHaveBeenCalledTimes(1);
	});
	it("bounds a hung uncooperative Source proof to 250ms and prevents late continuation", async () => {
		vi.useFakeTimers();
		const f = executionControlReceiverFixture();
		let resolve!: (response: Response) => void;
		f.transport.mockImplementationOnce(
			() =>
				new Promise((done) => {
					resolve = done;
				}),
		);
		const operation = expect(
			claimExecutionControl(f.request, f.options),
		).rejects.toThrow("EXECUTION_CONTROL_CLAIM_UNAVAILABLE");
		await vi.advanceTimersByTimeAsync(0);
		await vi.advanceTimersByTimeAsync(250);
		await operation;
		resolve(new Response("{}"));
		await Promise.resolve();
		await Promise.resolve();
		expect(f.transport).toHaveBeenCalledTimes(1);
		expect(f.options.store.updateAttempt).not.toHaveBeenCalled();
	});
	it.each([
		"bootstrap-pinned",
		"transfer-chunk",
		"restore",
		"install-current-auth",
		"start-restored",
	] as const)(
		"persists the FULL signed %s assertion at NEW authenticated claim birth",
		async (action) => {
			const f = executionControlReceiverFixture(action);
			await claimExecutionControl(f.request, f.options);
			const a = f.request.assertion;
			expect(f.attempt().journal.controlClaims?.[0]).toHaveProperty(
				"executionAssertionHash",
				executionCanonicalHash("execution-control-assertion", a),
			);
			const { signature: _signature, ...unsigned } = a;
			expect(executionCanonicalHash("execution-control-assertion", a)).not.toBe(
				executionCanonicalHash("execution-control-assertion", unsigned),
			);
		},
	);
	it.each(["observing", "unknown"] as const)(
		"pending Root custody %s blocks a new claim even if an inconsistent parent says open",
		async (state) => {
			const f = executionControlReceiverFixture("bootstrap-pinned");
			f.attempt().journal.rootTransport = {
				...syntheticRootCustody(
					f.allocation,
					f.attempt(),
					f.request.assertion.issuedAt,
				),
				state,
			};
			await expect(
				claimExecutionControl(f.request, f.options),
			).rejects.toThrow();
			expect(f.attempt().journal.controlClaims).toBeUndefined();
		},
	);
}
describe(
	"private authenticated durable claim receiver, no Root effects or grant",
	receiverTests,
);

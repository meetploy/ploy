import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { isNativeError } from "node:util/types";

import {
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";

import { db, eq, tables, pool } from "@meetploy/db";

import {
	promoteWithServingFence,
	withServingObservationLease,
} from "./serving-promotion.js";
import { servingIdentityKey } from "./serving-readiness.js";
import { testIdentity, testPolicy } from "./test-serving.js";

import type { ServingReceipt } from "./serving-evidence.js";
import type { ServingObservationLease } from "./serving-promotion.js";
import type { GatewayServingIdentity } from "./serving-readiness.js";

const policy = {
	...testPolicy,
	maximumGapMs: 2000,
	roundBudgetMs: 500,
	maximumReceiptAgeMs: 500,
	claimTtlMs: 1500,
	evidenceTtlMs: 10000,
};
let identity: GatewayServingIdentity;
const markers = new Set<string>();

function receipt(lease: ServingObservationLease): ServingReceipt {
	return {
		identityKey: servingIdentityKey(identity, policy),
		ownerToken: lease.ownerToken,
		roundId: randomUUID(),
		fence: 1,
		startedAtMs: Date.now(),
		ready: true,
		count: 4,
		firstPassedAtMs: Date.now() - 1000,
		lastPassedAtMs: Date.now(),
	};
}

function registerPromotionTests() {
	beforeAll(() => {
		const url = process.env.DATABASE_URL;
		if (
			!url ||
			!["localhost", "127.0.0.1", "[::1]"].includes(new URL(url).hostname)
		) {
			throw new Error("Explicit loopback test DATABASE_URL required");
		}
	});
	beforeEach(() => {
		const hostname = `fence-${randomUUID()}.example.test`;
		identity = {
			...testIdentity,
			hostname,
			servername: hostname,
			bindingId: randomUUID(),
		};
	});
	afterEach(async () => {
		for (const marker of markers) {
			await db.delete(tables.lock).where(eq(tables.lock.key, marker));
		}
		markers.clear();
	});
	describe("protected promotion on real local PostgreSQL", () => {
		it("commits a matching current owner and proof in one transaction", async () => {
			const result = await withServingObservationLease(
				identity,
				policy,
				async (lease) => {
					const marker = `${lease.resourceKey}:marker`;
					markers.add(marker);
					return await promoteWithServingFence(
						identity,
						policy,
						lease,
						receipt(lease),
						{ validate: async () => true },
						async (transaction) => {
							await transaction
								.insert(tables.lock)
								.values({ key: marker, owner: "synthetic-committed" });
							return true;
						},
					);
				},
			);
			expect(result).toBe(true);
			expect(
				await db.query.lock.findFirst({
					where: { key: { eq: [...markers][0] } },
				}),
			).toBeDefined();
		});
		it("A ready then expired/B failure/takeover cannot write from A's stale receipt", async () => {
			const validate = vi.fn(async () => true);
			const promote = vi.fn(async () => true);
			const result = await withServingObservationLease(
				identity,
				policy,
				async (ownerA) => {
					const old = receipt(ownerA);
					await db
						.update(tables.lock)
						.set({ updatedAt: new Date(0) })
						.where(eq(tables.lock.key, ownerA.resourceKey));
					await withServingObservationLease(
						identity,
						policy,
						async (ownerB) => {
							expect(ownerB.ownerToken).not.toBe(ownerA.ownerToken);
							// B owns the protected resource before resetting/failing its proof.
							return false;
						},
					);
					return await promoteWithServingFence(
						identity,
						policy,
						ownerA,
						old,
						{ validate },
						promote,
					);
				},
			);
			expect(result).toBe(false);
			expect(validate).not.toHaveBeenCalled();
			expect(promote).not.toHaveBeenCalled();
		});
		it("does not revive an expired owner even without a takeover", async () => {
			const promote = vi.fn(async () => true);
			const result = await withServingObservationLease(
				identity,
				policy,
				async (lease) => {
					await db
						.update(tables.lock)
						.set({ updatedAt: new Date(0) })
						.where(eq(tables.lock.key, lease.resourceKey));
					return await promoteWithServingFence(
						identity,
						policy,
						lease,
						receipt(lease),
						{ validate: async () => true },
						promote,
					);
				},
			);
			expect(result).toBe(false);
			expect(promote).not.toHaveBeenCalled();
		});
		it("does not execute a second observation callback without owning the claim", async () => {
			const other = vi.fn(async () => true);
			await withServingObservationLease(identity, policy, async () => {
				expect(
					await withServingObservationLease(identity, policy, other),
				).toBeNull();
			});
			expect(other).not.toHaveBeenCalled();
		});
		it("does not write after failed receipt validation", async () => {
			const promote = vi.fn(async () => true);
			const result = await withServingObservationLease(
				identity,
				policy,
				async (lease) =>
					await promoteWithServingFence(
						identity,
						policy,
						lease,
						receipt(lease),
						{ validate: async () => false },
						promote,
					),
			);
			expect(result).toBe(false);
			expect(promote).not.toHaveBeenCalled();
		});
		it("rejects a positive validation response that arrives after the proof freshness deadline", async () => {
			const shortPolicy = { ...policy, maximumReceiptAgeMs: 300 };
			const promote = vi.fn(async () => true);
			const clientErrors = captureDeadlineClientErrors();
			let result: boolean | null = null;
			try {
				result = await withServingObservationLease(
					identity,
					shortPolicy,
					async (lease) => {
						const old = {
							...receipt(lease),
							identityKey: servingIdentityKey(identity, shortPolicy),
							lastPassedAtMs: Date.now() - 200,
						};
						clientErrors.arm();
						try {
							return await promoteWithServingFence(
								identity,
								shortPolicy,
								lease,
								old,
								{
									validate: async () => {
										await new Promise<void>((resolve) =>
											setTimeout(resolve, 150),
										);
										return true;
									},
								},
								promote,
							);
						} finally {
							clientErrors.disarm();
						}
					},
				);
			} catch (error) {
				// PostgreSQL may enforce the same deadline before Node's timeout runs.
				const cause =
					error instanceof Error && "cause" in error ? error.cause : error;
				const message = cause instanceof Error ? cause.message : "";
				const code =
					typeof cause === "object" && cause !== null && "code" in cause
						? String(cause.code)
						: "";
				expect(
					[
						"Connection terminated unexpectedly",
						"terminating connection due to idle-in-transaction timeout",
						"Client has encountered a connection error and is not queryable",
					].includes(message) ||
						["25P03", "57014", "08006", "08003"].includes(code),
				).toBe(true);
			} finally {
				await clientErrors.finish();
			}
			expect(result).not.toBe(true);
			expect(promote).not.toHaveBeenCalled();
		});
		it("rejects a receipt from beyond the allowed clock-skew window before extending any budget", async () => {
			const shortPolicy = { ...policy, maximumReceiptAgeMs: 60 };
			const promote = vi.fn(async () => true);
			const result = await withServingObservationLease(
				identity,
				shortPolicy,
				async (lease) => {
					const future = {
						...receipt(lease),
						identityKey: servingIdentityKey(identity, shortPolicy),
						lastPassedAtMs: Date.now() + 5000,
					};
					return await promoteWithServingFence(
						identity,
						shortPolicy,
						lease,
						future,
						{
							validate: async () => {
								await new Promise<void>((resolve) => setTimeout(resolve, 100));
								return true;
							},
						},
						promote,
					);
				},
			);
			expect(result).toBe(false);
			expect(promote).not.toHaveBeenCalled();
		});
		it("rolls back all state/domain writes when a promotion CAS loses", async () => {
			const result = await withServingObservationLease(
				identity,
				policy,
				async (lease) => {
					const marker = `${lease.resourceKey}:rollback`;
					markers.add(marker);
					return await promoteWithServingFence(
						identity,
						policy,
						lease,
						receipt(lease),
						{ validate: async () => true },
						async (transaction) => {
							await transaction
								.insert(tables.lock)
								.values({ key: marker, owner: "must-rollback" });
							return false;
						},
					);
				},
			);
			expect(result).toBe(false);
			expect(
				await db.query.lock.findFirst({
					where: { key: { eq: [...markers][0] } },
				}),
			).toBeUndefined();
		});
	});
}
registerPromotionTests();
interface DeadlineClientError {
	client: EventEmitter;
	error: unknown;
}
function assertExpectedDeadlineClientErrors(
	errors: readonly DeadlineClientError[],
) {
	expect(errors.length).toBeLessThanOrEqual(2);
	if (errors.length === 0) {
		return;
	}
	expect(errors[0].error).toMatchObject({ code: "25P03" });
	if (errors.length === 2) {
		expect(errors[1].client).toBe(errors[0].client);
		const error = errors[1].error;
		if (typeof error !== "object" || error === null) {
			throw Error("Unexpected deadline client error");
		}
		expect("code" in error ? error.code : undefined).toBeUndefined();
		expect("message" in error ? error.message : undefined).toBe(
			"Connection terminated unexpectedly",
		);
	}
}
function captureDeadlineClientErrors() {
	const errors: DeadlineClientSignal[] = [];
	let captured = false;
	let ended = false;
	let resolveEnd: () => void = () => undefined;
	const end = new Promise<void>((resolve) => {
		resolveEnd = resolve;
	});
	let removeListeners: (() => void) | undefined;
	const acquire = (client: EventEmitter) => {
		expect(captured).toBe(false);
		captured = true;
		const onError = (error: unknown) => {
			errors.push({ client, error, channel: "client" });
		};
		const connection = "connection" in client ? client.connection : undefined;
		if (!(connection instanceof EventEmitter)) {
			throw Error("Missing owned PostgreSQL connection");
		}
		const onBackendError = (error: unknown) => {
			errors.push({ client, error, channel: "backend" });
		};
		const onEnd = () => {
			ended = true;
			resolveEnd();
		};
		client.on("error", onError);
		connection.on("errorMessage", onBackendError);
		client.once("end", onEnd);
		removeListeners = () => {
			client.removeListener("error", onError);
			connection.removeListener("errorMessage", onBackendError);
			client.removeListener("end", onEnd);
		};
	};
	const disarm = () => {
		pool.removeListener("acquire", acquire);
	};
	return {
		arm: () => {
			pool.once("acquire", acquire);
		},
		disarm,
		async finish() {
			disarm();
			try {
				await new Promise<void>((resolve) => setImmediate(resolve));
				if (
					errors.some(
						({ error }) =>
							typeof error === "object" &&
							error !== null &&
							"code" in error &&
							error.code === "25P03",
					) &&
					!ended
				) {
					await end;
				}
				assertExpectedDeadlineClientErrors(
					normalizeDeadlineClientErrors(errors),
				);
			} finally {
				removeListeners?.();
			}
		},
	};
}
function deadlineClientErrorSequenceControls() {
	const first = new EventEmitter(),
		other = new EventEmitter();
	const timeout = {
		client: first,
		error: Object.assign(new Error("expected idle deadline"), {
			code: "25P03",
		}),
	};
	const terminated = {
		client: first,
		error: new Error("Connection terminated unexpectedly"),
	};
	for (const valid of [[], [timeout], [timeout, terminated]]) {
		expect(() => assertExpectedDeadlineClientErrors(valid)).not.toThrow();
	}
	const unexpected = {
		client: first,
		error: Object.assign(new Error("unexpected"), { code: "XX000" }),
	};
	for (const invalid of [
		[terminated],
		[unexpected],
		[terminated, timeout],
		[timeout, timeout],
		[timeout, unexpected],
		[timeout, { client: other, error: terminated.error }],
		[timeout, { client: first, error: new Error("other uncoded error") }],
		[
			timeout,
			{
				client: first,
				error: Object.assign(new Error("Connection terminated unexpectedly"), {
					code: "08006",
				}),
			},
		],
		[timeout, terminated, terminated],
	]) {
		expect(() => assertExpectedDeadlineClientErrors(invalid)).toThrow();
	}
}

it(
	"accepts only the exact per-client idle-timeout event sequence and rejects every unexpected negative control",
	deadlineClientErrorSequenceControls,
);
interface DeadlineClientSignal extends DeadlineClientError {
	channel: "backend" | "client";
}
function normalizeDeadlineClientErrors(
	signals: readonly DeadlineClientSignal[],
): DeadlineClientError[] {
	const errors: DeadlineClientError[] = [];
	const seen = new Map<
		EventEmitter,
		Map<object, { backend: number; client: number }>
	>();
	for (const signal of signals) {
		const error = signal.error;
		if (signal.channel === "backend") {
			expect(error).toHaveProperty("code");
		}
		if (isNativeError(error)) {
			let clientErrors = seen.get(signal.client);
			if (!clientErrors) {
				clientErrors = new Map();
				seen.set(signal.client, clientErrors);
			}
			const counts = clientErrors.get(error) ?? { backend: 0, client: 0 };
			counts[signal.channel]++;
			clientErrors.set(error, counts);
			const other = signal.channel === "backend" ? "client" : "backend";
			if (counts[signal.channel] === 1 && counts[other] === 1) {
				continue;
			}
		}
		errors.push({ client: signal.client, error });
	}
	return errors;
}
function deadlineClientChannelControls() {
	const first = new EventEmitter(),
		other = new EventEmitter();
	const error = Object.assign(new Error("expected idle timeout"), {
		code: "25P03",
	});
	const end = new Error("Connection terminated unexpectedly");
	const backend: DeadlineClientSignal = {
		client: first,
		error,
		channel: "backend",
	};
	const client: DeadlineClientSignal = {
		client: first,
		error,
		channel: "client",
	};
	const termination: DeadlineClientSignal = {
		client: first,
		error: end,
		channel: "client",
	};
	for (const signals of [
		[],
		[backend],
		[client],
		[backend, client],
		[client, backend],
		[backend, termination],
		[backend, client, termination],
		[client, backend, termination],
	]) {
		expect(() =>
			assertExpectedDeadlineClientErrors(
				normalizeDeadlineClientErrors(signals),
			),
		).not.toThrow();
	}
	for (const signals of [
		[backend, backend],
		[client, client],
		[backend, client, backend],
		[backend, client, client],
		[backend, { ...client, client: other }],
		[
			backend,
			{
				...client,
				error: Object.assign(new Error("different object"), { code: "25P03" }),
			},
		],
		[termination, backend],
		[backend, termination, termination],
		[
			{
				...backend,
				error: Object.assign(new Error("unexpected"), { code: "XX000" }),
			},
		],
		[backend, { ...termination, channel: "backend" as const }],
	]) {
		expect(() =>
			assertExpectedDeadlineClientErrors(
				normalizeDeadlineClientErrors(signals),
			),
		).toThrow();
	}
	const plain = { code: "25P03" };
	expect(() =>
		assertExpectedDeadlineClientErrors(
			normalizeDeadlineClientErrors([
				{ ...backend, error: plain },
				{ ...client, error: plain },
			]),
		),
	).toThrow();
	const spoofed = { code: "25P03", [Symbol.toStringTag]: "Error" };
	expect(() =>
		assertExpectedDeadlineClientErrors(
			normalizeDeadlineClientErrors([
				{ ...backend, error: spoofed },
				{ ...client, error: spoofed },
			]),
		),
	).toThrow();
}

it(
	"normalizes only one identical error object mirrored across the same owned client's channels",
	deadlineClientChannelControls,
);

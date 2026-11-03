import { expect, test } from "vitest";

import { executionCanonicalHash } from "./execution-authority.js";
import {
	assertExecutionInitialJournalTransition,
	executionInitialJournalSchema,
	initialLifecycleHoldsAllocation,
} from "./execution-initial-journal.js";
import {
	executionInitialLifecycleRequestHash,
	signExecutionInitialLifecycleRequest,
} from "./execution-initial-lifecycle.js";
import { executionAttemptRecordSchema } from "./execution-ledger.js";
import { signControllerReadyEvidence } from "./execution-proof-auth.js";
import { initialLifecycleFixture } from "./testing/execution-initial-lifecycle.fixture.js";

function unsigned<T extends { signature: string }>(value: T) {
	const { signature: _signature, ...body } = value;
	return body;
}
function fixture() {
	const f = initialLifecycleFixture(),
		initial = {
			...f.initial,
			registrationReceiptId: f.initial.subject.originalAdmissionReceiptId,
		};
	const provision = signExecutionInitialLifecycleRequest(
		{ ...unsigned(f.request("provision")), initial },
		f.backendPrivate,
	);
	const start = signExecutionInitialLifecycleRequest(
		{ ...unsigned(f.start), initial },
		f.backendPrivate,
	);
	const commitment = {
		requestHash: executionInitialLifecycleRequestHash(start),
		configSha256: f.configSha256,
		configByteLength: f.configByteLength,
	};
	const stop = signExecutionInitialLifecycleRequest(
		{
			...unsigned(f.request("stop")),
			initial,
			originalStartCommitment: commitment,
		},
		f.backendPrivate,
	);
	const journal = executionInitialJournalSchema.parse({
		version: 1,
		ownerBootId: "11111111-1111-4111-8111-111111111111",
		source: {
			initialAgentHash: f.initialAgentHash,
			apiUrl: f.config.apiUrl,
			publicSource: f.config.initialExecution.publicSource,
			witnessHash: "f".repeat(64),
		},
		provision: { request: provision, state: "intent" },
	});
	const ready = signControllerReadyEvidence(
		{
			...unsigned(f.ready),
			subject: {
				...f.ready.subject,
				physicalSandboxId: "_ploy:private-execution:v2:PUBLIC-physical",
			},
		},
		f.evidencePrivate,
	);
	const s = initial.subject,
		assigned = ready.subject;
	const before = executionAttemptRecordSchema.parse({
		id: s.attemptId,
		allocationId: s.allocationId,
		organizationId: s.organizationId,
		projectId: s.projectId,
		sandboxId: "PUBLIC-sandbox-row",
		physicalSandboxId: assigned.physicalSandboxId,
		epoch: 1,
		bootId: s.bootId,
		assignedScopeHash: assigned.assignedScopeHash,
		requestHash: "a".repeat(64),
		idempotencyKey: "PUBLIC-create",
		provider: "boat",
		providerHandle: null,
		active: true,
		casRevision: 1,
		status: "reserved",
		binding: {
			schemaVersion: 2,
			source: s,
			physicalSandboxId: assigned.physicalSandboxId,
			assignedScopeHash: assigned.assignedScopeHash,
			platformControllerSha256: ready.platformControllerSha256,
		},
		journal: { schemaVersion: 2, slots: {}, chunks: [] },
	});
	const first = executionAttemptRecordSchema.parse({
		...before,
		casRevision: 2,
		journal: { ...before.journal, initialLifecycle: journal },
	});
	const complete = () =>
		executionAttemptRecordSchema.parse({
			...first,
			casRevision: 3,
			providerHandle: "bx_PUBLICfixture",
			status: "controller-ready",
			journal: {
				...first.journal,
				initialLifecycle: {
					...journal,
					provision: { ...journal.provision, state: "committed" },
				},
				controllerReadyEvidence: ready,
				slots: {
					create: {
						requestHash: "a".repeat(64),
						idempotencyKey: "PUBLIC-create",
						state: "committed",
					},
					"controller-install": {
						requestHash: "b".repeat(64),
						idempotencyKey: "PUBLIC-install",
						state: "committed",
						receiptId: ready.subject.controllerRegistrationId,
						evidenceHash: executionCanonicalHash(
							"controller-ready-evidence",
							ready,
						),
					},
				},
			},
		});
	return {
		...f,
		initial,
		provision,
		start,
		stop,
		commitment,
		journal,
		before,
		first,
		complete,
	};
}
function journalTests() {
	test("admits new initial-only intent on actual reserved epoch1 and never returns an owner", () => {
		const f = fixture();
		expect(() =>
			assertExecutionInitialJournalTransition(f.before, f.first),
		).not.toThrow();
		expect(initialLifecycleHoldsAllocation(f.first)).toBe(true);
		expect(f.journal).not.toHaveProperty("owner");
	});
	test.each(["allocated", "old-slots", "not-reserved"])(
		"cannot backfill/adopt an existing %s attempt",
		(mode) => {
			const f = fixture();
			const before = {
				...f.before,
				...(mode === "allocated"
					? { providerHandle: "bx_PUBLICfixture" }
					: mode === "not-reserved"
						? { status: "unknown" as const }
						: {
								journal: {
									...f.before.journal,
									slots: {
										create: {
											requestHash: "a".repeat(64),
											idempotencyKey: "PUBLIC-create",
											state: "intent" as const,
										},
									},
								},
							}),
			};
			expect(() =>
				assertExecutionInitialJournalTransition(before, f.first),
			).toThrow();
		},
	);
	test("original signed manifest/source/boot identity cannot be rewritten or removed", () => {
		const f = fixture();
		for (const patch of [
			{ ownerBootId: "22222222-2222-4222-8222-222222222222" },
			{ source: { ...f.journal.source, witnessHash: "0".repeat(64) } },
		]) {
			const next = {
				...f.first,
				journal: {
					...f.first.journal,
					initialLifecycle: { ...f.journal, ...patch },
				},
			};
			expect(() =>
				assertExecutionInitialJournalTransition(f.first, next),
			).toThrow();
		}
		expect(() =>
			assertExecutionInitialJournalTransition(f.first, f.before),
		).toThrow();
		expect(() =>
			executionInitialJournalSchema.parse({
				...f.journal,
				config: f.configBytes,
			}),
		).toThrow();
	});
	test("confirmed provision requires real matching controller/create journal slots", () => {
		const f = fixture();
		expect(() =>
			assertExecutionInitialJournalTransition(f.first, f.complete()),
		).not.toThrow();
		expect(() =>
			executionAttemptRecordSchema.parse({
				...f.first,
				journal: {
					...f.first.journal,
					initialLifecycle: {
						...f.journal,
						provision: { ...f.journal.provision, state: "committed" },
					},
				},
			}),
		).toThrow();
	});
	test("unknown provision cannot return to intent or committed execution", () => {
		const f = fixture();
		const unknown = {
			...f.first,
			journal: {
				...f.first.journal,
				initialLifecycle: {
					...f.journal,
					provision: { ...f.journal.provision, state: "unknown" as const },
				},
			},
		};
		expect(() =>
			assertExecutionInitialJournalTransition(f.first, unknown),
		).not.toThrow();
		expect(() =>
			assertExecutionInitialJournalTransition(unknown, f.first),
		).toThrow();
		expect(() =>
			assertExecutionInitialJournalTransition(unknown, f.complete()),
		).toThrow();
	});
	test("START is one-shot, cannot skip phases or be backfilled after STOP", () => {
		const f = fixture(),
			before = f.complete();
		const start = {
			request: f.start as Extract<typeof f.start, { action: "start" }>,
			stagingId: "33333333-3333-4333-8333-333333333333",
			state: "intent" as const,
		};
		const next = {
			...before,
			journal: {
				...before.journal,
				initialLifecycle: { ...before.journal.initialLifecycle!, start },
			},
		};
		expect(() =>
			assertExecutionInitialJournalTransition(before, next),
		).not.toThrow();
		const skipped = {
			...next,
			journal: {
				...next.journal,
				initialLifecycle: {
					...next.journal.initialLifecycle,
					start: { ...start, state: "installed" as const },
				},
			},
		};
		expect(() =>
			assertExecutionInitialJournalTransition(next, skipped),
		).toThrow();
		const changed = {
			...next,
			journal: {
				...next.journal,
				initialLifecycle: {
					...next.journal.initialLifecycle,
					start: {
						...start,
						stagingId: "44444444-4444-4444-8444-444444444444",
					},
				},
			},
		};
		expect(() =>
			assertExecutionInitialJournalTransition(next, changed),
		).toThrow();
	});
	test("null STOP cannot acquire a slot if START exists; mutation nonces cannot collide", () => {
		const f = fixture();
		const start = {
			request: f.start,
			stagingId: "33333333-3333-4333-8333-333333333333",
			state: "intent",
		};
		const nullStop = signExecutionInitialLifecycleRequest(
			{ ...unsigned(f.stop), originalStartCommitment: null },
			f.backendPrivate,
		);
		expect(() =>
			executionInitialJournalSchema.parse({
				...f.complete().journal.initialLifecycle,
				start,
				stop: { request: nullStop, state: "intent" },
			}),
		).toThrow();
		const sameNonce = signExecutionInitialLifecycleRequest(
			{ ...unsigned(f.start), nonce: f.provision.nonce },
			f.backendPrivate,
		);
		expect(() =>
			executionInitialJournalSchema.parse({
				...f.complete().journal.initialLifecycle,
				start: { ...start, request: sameNonce },
			}),
		).toThrow();
	});
	test("only confirmed actual completed original deletion releases the allocation hold", () => {
		const f = fixture(),
			row = f.complete();
		const nullStop = signExecutionInitialLifecycleRequest(
			{ ...unsigned(f.stop), originalStartCommitment: null },
			f.backendPrivate,
		);
		const stop = {
			request: nullStop as Extract<typeof nullStop, { action: "stop" }>,
			state: "completed" as const,
			deletion: {
				provider: "boat" as const,
				handle: row.providerHandle!,
				operationId: "PUBLIC-deletion",
				acceptedAt: 2010,
				status: "completed" as const,
				completedAt: 2020,
			},
		};
		const ended = executionAttemptRecordSchema.parse({
			...row,
			active: false,
			status: "erased",
			journal: {
				...row.journal,
				initialLifecycle: { ...row.journal.initialLifecycle!, stop },
			},
		});
		expect(initialLifecycleHoldsAllocation(ended)).toBe(false);
		expect(() =>
			executionAttemptRecordSchema.parse({
				...ended,
				journal: {
					...ended.journal,
					initialLifecycle: {
						...ended.journal.initialLifecycle!,
						stop: {
							...stop,
							deletion: { ...stop.deletion, handle: "bx_OTHER" },
						},
					},
				},
			}),
		).toThrow();
		expect(() =>
			executionInitialJournalSchema.parse({
				...f.journal,
				stop: { request: nullStop, state: "completed" },
			}),
		).toThrow();
	});
	test("STOP retains intended context without fabricating START and forbids later backfill", () => {
		const f = fixture(),
			before = f.complete();
		const next = executionAttemptRecordSchema.parse({
			...before,
			casRevision: before.casRevision + 1,
			journal: {
				...before.journal,
				initialLifecycle: {
					...before.journal.initialLifecycle!,
					stop: { request: f.stop, state: "intent" },
				},
			},
		});
		expect(() =>
			assertExecutionInitialJournalTransition(before, next),
		).not.toThrow();
		expect(next.journal.initialLifecycle!.start).toBeUndefined();
		expect(
			next.journal.initialLifecycle!.stop!.request.originalStartCommitment,
		).toEqual(f.commitment);
		if (f.start.action !== "start") {
			throw Error("Expected signed START fixture");
		}
		const late = {
			...next,
			casRevision: next.casRevision + 1,
			journal: {
				...next.journal,
				initialLifecycle: {
					...next.journal.initialLifecycle!,
					start: {
						request: f.start,
						stagingId: "33333333-3333-4333-8333-333333333333",
						state: "intent" as const,
					},
				},
			},
		};
		expect(() => assertExecutionInitialJournalTransition(next, late)).toThrow();
	});
	test("an existing accepted START never accepts a different nonnull STOP context", () => {
		const f = fixture();
		const stop = signExecutionInitialLifecycleRequest(
			{
				...unsigned(f.stop),
				originalStartCommitment: {
					...f.commitment,
					configSha256: "0".repeat(64),
				},
			},
			f.backendPrivate,
		);
		expect(() =>
			executionInitialJournalSchema.parse({
				...f.complete().journal.initialLifecycle,
				start: {
					request: f.start,
					stagingId: "33333333-3333-4333-8333-333333333333",
					state: "intent",
				},
				stop: { request: stop, state: "intent" },
			}),
		).toThrow();
	});
}
journalTests();

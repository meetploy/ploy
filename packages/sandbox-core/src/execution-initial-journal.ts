import { z } from "zod";

import {
	ExecutionAuthorityError,
	executionCanonicalHash,
	executionSignedBytes,
} from "./execution-authority.js";
import {
	executionInitialLifecycleConfigSchema,
	executionInitialLifecycleRequestSchema,
	executionInitialLifecycleRequestHash,
} from "./execution-initial-lifecycle.js";

import type { ExecutionAttemptRecord } from "./execution-ledger.js";

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const time = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const uuid = z.string().uuid();
const provisionRequest = z.lazy(
	() => executionInitialLifecycleRequestSchema.options[1],
);
const startRequest = z.lazy(
	() => executionInitialLifecycleRequestSchema.options[2],
);
const stopRequest = z.lazy(
	() => executionInitialLifecycleRequestSchema.options[4],
);
const source = z
	.object({
		initialAgentHash: hash,
		apiUrl: z.lazy(() => executionInitialLifecycleConfigSchema.shape.apiUrl),
		publicSource: z.lazy(
			() =>
				executionInitialLifecycleConfigSchema.shape.initialExecution.shape
					.publicSource,
		),
		witnessHash: hash,
	})
	.strict();
const deletion = z
	.object({
		provider: z.literal("boat"),
		handle: z.string().regex(/^bx_[A-Za-z0-9_-]{1,200}$/),
		operationId: z
			.string()
			.min(1)
			.max(255)
			.regex(/^[\x21-\x7e]+$/),
		acceptedAt: time,
		status: z.enum(["pending", "completed"]),
		completedAt: time.optional(),
	})
	.strict()
	.refine((value) =>
		value.status === "pending"
			? value.completedAt === undefined
			: value.completedAt !== undefined && value.completedAt > 0,
	);
const provision = z
	.object({
		request: provisionRequest,
		state: z.enum(["intent", "committed", "unknown", "tainted"]),
	})
	.strict();
const start = z
	.object({
		request: startRequest,
		stagingId: uuid,
		state: z.enum([
			"intent",
			"reserved",
			"installed",
			"started",
			"unknown",
			"tainted",
		]),
		observationHash: hash.optional(),
		process: z
			.object({
				pid: z.number().int().positive(),
				startTicks: z.string().regex(/^[0-9]+$/),
				pgid: z.number().int().positive(),
			})
			.strict()
			.optional(),
	})
	.strict();
const stop = z
	.object({
		request: stopRequest,
		state: z.enum(["intent", "pending", "completed", "unknown"]),
		deletion: deletion.optional(),
	})
	.strict();
/** Persisted selectors/receipts ONLY. Serialized data never constructs a RAM execution owner. */
export const executionInitialJournalSchema = z
	.object({
		version: z.literal(1),
		ownerBootId: uuid,
		source,
		provision,
		start: start.optional(),
		stop: stop.optional(),
	})
	.strict()
	.superRefine((value, context) => {
		const initial = value.provision.request.initial;
		const signed = [
			value.provision.request,
			...(value.start ? [value.start.request] : []),
			...(value.stop ? [value.stop.request] : []),
		];
		if (
			signed.some(
				(request) =>
					!executionInitialLifecycleRequestSchema.safeParse(request).success,
			)
		) {
			context.addIssue({
				code: "custom",
				message: "Malformed original signed manifest",
			});
		}
		if (
			new Set(signed.map((request) => request.nonce)).size !== signed.length ||
			signed.some((request) => !same(request.initial, initial))
		) {
			context.addIssue({
				code: "custom",
				message: "Initial journal selector/nonce mismatch",
			});
		}
		if (
			value.start &&
			(value.provision.state !== "committed" ||
				value.start.request.initialAgentHash !== value.source.initialAgentHash)
		) {
			context.addIssue({
				code: "custom",
				message: "Start requires original confirmed provision and agent",
			});
		}
		if (
			value.start?.state === "started" &&
			(!value.start.observationHash || !value.start.process)
		) {
			context.addIssue({
				code: "custom",
				message: "Started state requires actual observation",
			});
		}
		if (value.stop) {
			const expected = value.start
				? {
						requestHash: executionInitialLifecycleRequestHash(
							value.start.request,
						),
						configSha256: value.start.request.configSha256,
						configByteLength: value.start.request.configByteLength,
					}
				: null;
			if (
				(value.start &&
					!same(value.stop.request.originalStartCommitment, expected)) ||
				(value.stop.state === "completed" &&
					value.stop.deletion?.status !== "completed") ||
				(value.stop.state === "pending" &&
					value.stop.deletion?.status !== "pending")
			) {
				context.addIssue({
					code: "custom",
					message: "Stop differs from original start/deletion receipt",
				});
			}
		}
		if (executionSignedBytes(value).length > 65536) {
			context.addIssue({
				code: "custom",
				message: "Initial journal too large",
			});
		}
	});
export type ExecutionInitialJournal = z.infer<
	typeof executionInitialJournalSchema
>;
function same(a: unknown, b: unknown) {
	return (
		executionCanonicalHash("initial-journal-compare", a) ===
		executionCanonicalHash("initial-journal-compare", b)
	);
}
function denied(): never {
	throw new ExecutionAuthorityError("EXECUTION_INITIAL_JOURNAL_INVALID");
}
const provisionSteps: Record<
	ExecutionInitialJournal["provision"]["state"],
	readonly string[]
> = {
	intent: ["intent", "committed", "unknown", "tainted"],
	committed: ["committed"],
	unknown: ["unknown", "tainted"],
	tainted: ["tainted"],
};
const startSteps: Record<
	NonNullable<ExecutionInitialJournal["start"]>["state"],
	readonly string[]
> = {
	intent: ["intent", "reserved", "unknown", "tainted"],
	reserved: ["reserved", "installed", "unknown", "tainted"],
	installed: ["installed", "started", "unknown", "tainted"],
	started: ["started", "unknown", "tainted"],
	unknown: ["unknown", "tainted"],
	tainted: ["tainted"],
};
function unchanged<T extends { state: string }>(
	before: T,
	after: T,
	table: Record<string, readonly string[]>,
) {
	const { state: _a, ...old } = before,
		{ state: _b, ...next } = after;
	if (!same(old, next) || !table[before.state]?.includes(after.state)) {
		return denied();
	}
}
export function assertExecutionInitialJournalTransition(
	before: ExecutionAttemptRecord,
	after: ExecutionAttemptRecord,
): void {
	const old = before.journal.initialLifecycle,
		next = after.journal.initialLifecycle;
	if (!old && !next) {
		return;
	}
	if (!next) {
		return denied();
	}
	const value = executionInitialJournalSchema.parse(next);
	assertExecutionInitialJournalBinding(after);
	if (
		after.epoch !== 1 ||
		!("originalAdmissionReceiptId" in after.binding.source) ||
		!same(value.provision.request.initial.subject, after.binding.source) ||
		value.provision.request.initial.registrationReceiptId !==
			after.binding.source.originalAdmissionReceiptId ||
		after.journal.rootTransport ||
		(after.journal.controlClaims?.length ?? 0) > 0 ||
		after.journal.recoveryAdmissionV3
	) {
		return denied();
	}
	if (!old) {
		if (
			before.status !== "reserved" ||
			!before.active ||
			before.providerHandle !== null ||
			Object.keys(before.journal.slots).length !== 0 ||
			before.journal.creation ||
			before.journal.controllerReadyEvidence ||
			value.provision.state !== "intent" ||
			value.start ||
			value.stop
		) {
			return denied();
		}
		return;
	}
	const previous = executionInitialJournalSchema.parse(old);
	if (
		previous.ownerBootId !== value.ownerBootId ||
		!same(previous.source, value.source)
	) {
		return denied();
	}
	unchanged(previous.provision, value.provision, provisionSteps);
	if (previous.start && !value.start) {
		return denied();
	}
	if (
		!previous.start &&
		value.start &&
		(previous.provision.state !== "committed" ||
			value.start.state !== "intent" ||
			previous.stop)
	) {
		return denied();
	}
	if (previous.start && value.start) {
		if (
			!same(previous.start.request, value.start.request) ||
			previous.start.stagingId !== value.start.stagingId ||
			!startSteps[previous.start.state].includes(value.start.state) ||
			(previous.start.observationHash &&
				previous.start.observationHash !== value.start.observationHash) ||
			(previous.start.process &&
				!same(previous.start.process, value.start.process))
		) {
			return denied();
		}
	}
	if (previous.stop && !value.stop) {
		return denied();
	}
	if (!previous.stop && value.stop && value.stop.state !== "intent") {
		return denied();
	}
	if (previous.stop && value.stop) {
		if (
			!same(previous.stop.request, value.stop.request) ||
			(previous.stop.state === "completed" &&
				!same(previous.stop, value.stop)) ||
			(previous.stop.state !== "intent" && value.stop.state === "intent")
		) {
			return denied();
		}
		const prior = previous.stop.deletion,
			receipt = value.stop.deletion;
		if (
			value.stop.state === "completed" &&
			prior?.status !== "pending" &&
			prior?.status !== "completed"
		) {
			return denied();
		}
		if (
			prior &&
			(!receipt ||
				prior.provider !== receipt.provider ||
				prior.handle !== receipt.handle ||
				prior.operationId !== receipt.operationId ||
				prior.acceptedAt !== receipt.acceptedAt ||
				(prior.status === "completed" && !same(prior, receipt)))
		) {
			return denied();
		}
	}
	if (
		value.stop?.deletion &&
		(value.stop.deletion.provider !== after.provider ||
			value.stop.deletion.handle !== after.providerHandle)
	) {
		return denied();
	}
}
export function assertExecutionInitialJournalBinding(
	attempt: ExecutionAttemptRecord,
): void {
	const raw = attempt.journal.initialLifecycle;
	if (!raw) {
		return;
	}
	const value = executionInitialJournalSchema.parse(raw);
	if (
		value.provision.state === "committed" &&
		(!attempt.providerHandle ||
			!attempt.journal.controllerReadyEvidence ||
			attempt.journal.slots.create?.state !== "committed" ||
			attempt.journal.slots["controller-install"]?.state !== "committed")
	) {
		return denied();
	}
	if (
		attempt.epoch !== 1 ||
		!("originalAdmissionReceiptId" in attempt.binding.source) ||
		!same(value.provision.request.initial.subject, attempt.binding.source) ||
		value.provision.request.initial.registrationReceiptId !==
			attempt.binding.source.originalAdmissionReceiptId ||
		attempt.journal.rootTransport ||
		(attempt.journal.controlClaims?.length ?? 0) > 0 ||
		attempt.journal.recoveryAdmissionV3 ||
		(value.stop?.deletion &&
			(value.stop.deletion.provider !== attempt.provider ||
				value.stop.deletion.handle !== attempt.providerHandle))
	) {
		return denied();
	}
}
export function initialLifecycleHoldsAllocation(
	attempt: ExecutionAttemptRecord,
): boolean {
	const value = attempt.journal.initialLifecycle;
	if (!value) {
		return false;
	}
	if (value.stop) {
		return !(
			attempt.status === "erased" &&
			!attempt.active &&
			value.stop.state === "completed" &&
			value.stop.deletion?.status === "completed"
		);
	}
	return (
		value.provision.state !== "committed" ||
		(value.start !== undefined && value.start.state !== "started")
	);
}
export function initialLifecycleTeardownConfirmed(
	attempt: ExecutionAttemptRecord,
): boolean {
	const stop = attempt.journal.initialLifecycle?.stop,
		receipt = stop?.deletion;
	return (
		attempt.status === "erased" &&
		!attempt.active &&
		stop?.state === "completed" &&
		receipt?.status === "completed" &&
		receipt.provider === attempt.provider &&
		receipt.handle === attempt.providerHandle &&
		typeof receipt.completedAt === "number" &&
		receipt.completedAt > 0
	);
}

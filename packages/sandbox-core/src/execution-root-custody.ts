import { z } from "zod";

import {
	ExecutionAuthorityError,
	executionSignedBytes,
} from "./execution-authority.js";
import {
	rootBootTargetSchema,
	rootTransportContextSchema,
} from "./execution-root-context.js";

const id = z.string().regex(/^[A-Za-z0-9_.:-]{1,200}$/);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const time = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const uuid = z
	.string()
	.regex(
		/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/,
	);
const common = z
	.object({
		schemaVersion: z.literal(1),
		intentId: id,
		ownerBootId: uuid,
		provider: z.literal("boat"),
		providerHandle: id,
		target: z.lazy(() => rootBootTargetSchema),
		controllerInstallRequestHash: hash,
		protectedBootstrapSha256: hash,
		initialIssuerHash: hash,
		recipientChallengeHash: hash,
		initialSourceProofHash: hash,
		initialSourceNotAfter: time,
		createdAt: time,
		deliveryExpiresAt: time,
		readExpiresAt: time,
	})
	.strict();
const prepared = z
	.object({
		context: z.lazy(() => rootTransportContextSchema),
		rootObservedAt: time,
		observationHash: hash,
		recipientEvidenceHash: hash,
		envelopeHash: hash,
		grantSha256: hash,
		ticketHash: hash,
		preparedAt: time,
	})
	.strict();
const receipt = z
	.object({
		state: z.literal("committed"),
		provisionId: id,
		envelopeHash: hash,
		ticketHash: hash,
	})
	.strict();
/** Strict bounded custody METADATA only. None of these fields proves RAM ownership, Root completion or permission. */
export const executionRootTransportJournalSchema = z
	.discriminatedUnion("state", [
		common.extend({ state: z.literal("observing") }).strict(),
		common.extend({ state: z.literal("prepared"), prepared }).strict(),
		common
			.extend({ state: z.literal("unknown"), prepared: prepared.optional() })
			.strict(),
		common
			.extend({
				state: z.literal("committed"),
				prepared,
				receipt,
				receiptObservedAt: time,
			})
			.strict(),
	])
	.superRefine((value, context) => {
		const bad = () =>
			context.addIssue({
				code: "custom",
				message: "Root transport custody pins or original lifetime differ",
			});
		if (
			value.createdAt >= value.deliveryExpiresAt ||
			value.deliveryExpiresAt - value.createdAt > 30000 ||
			value.deliveryExpiresAt > value.initialSourceNotAfter ||
			value.deliveryExpiresAt > value.readExpiresAt ||
			value.readExpiresAt !== value.target.originalExecutionExpiresAt
		) {
			bad();
		}
		if ("prepared" in value && value.prepared) {
			const p = value.prepared;
			if (
				!same(p.context.target, value.target) ||
				p.rootObservedAt < value.createdAt ||
				p.rootObservedAt > p.preparedAt ||
				p.preparedAt >= value.deliveryExpiresAt ||
				value.deliveryExpiresAt - p.rootObservedAt > 30000 ||
				p.context.operatorOrigin.length === 0
			) {
				bad();
			}
		}
		if (
			value.state === "committed" &&
			(value.receipt.provisionId !== value.prepared.context.provisionId ||
				value.receipt.envelopeHash !== value.prepared.envelopeHash ||
				value.receipt.ticketHash !== value.prepared.ticketHash ||
				value.receiptObservedAt < value.prepared.preparedAt ||
				value.receiptObservedAt >= value.readExpiresAt)
		) {
			bad();
		}
	});
export type ExecutionRootTransportJournal = z.infer<
	typeof executionRootTransportJournalSchema
>;
function conflict(): never {
	throw new ExecutionAuthorityError(
		"EXECUTION_ROOT_TRANSPORT_CUSTODY_CONFLICT",
	);
}
function same(a: unknown, b: unknown): boolean {
	return executionSignedBytes(a).equals(executionSignedBytes(b));
}
function original(value: ExecutionRootTransportJournal) {
	const { state: _state, ...fields } = value;
	const {
		prepared: _prepared,
		receipt: _receipt,
		receiptObservedAt: _observed,
		...pins
	} = fields as typeof fields & {
		prepared?: unknown;
		receipt?: unknown;
		receiptObservedAt?: unknown;
	};
	return pins;
}
/** Storage transition invariant ONLY. A real producer must independently prove original RAM ownership and actual positive Root receipt; this function cannot mint either. */
export function assertRootTransportTransition(
	rawBefore: ExecutionRootTransportJournal | undefined,
	rawAfter: ExecutionRootTransportJournal | undefined,
): void {
	try {
		if (rawBefore === undefined) {
			if (
				rawAfter !== undefined &&
				executionRootTransportJournalSchema.parse(rawAfter).state !==
					"observing"
			) {
				return conflict();
			}
			return;
		}
		if (rawAfter === undefined) {
			return conflict();
		}
		const before = executionRootTransportJournalSchema.parse(rawBefore),
			after = executionRootTransportJournalSchema.parse(rawAfter);
		if (!same(original(before), original(after))) {
			return conflict();
		}
		if (before.state === "committed") {
			if (!same(before, after)) {
				return conflict();
			}
			return;
		}
		const oldPrepared = "prepared" in before ? before.prepared : undefined;
		const newPrepared = "prepared" in after ? after.prepared : undefined;
		if (
			oldPrepared !== undefined &&
			(newPrepared === undefined || !same(oldPrepared, newPrepared))
		) {
			return conflict();
		}
		if (before.state === after.state) {
			if (!same(before, after)) {
				return conflict();
			}
			return;
		}
		if (
			before.state === "observing" &&
			(after.state === "prepared" ||
				(after.state === "unknown" && newPrepared === undefined))
		) {
			return;
		}
		if (
			before.state === "prepared" &&
			(after.state === "unknown" || after.state === "committed")
		) {
			return;
		}
		if (
			before.state === "unknown" &&
			oldPrepared !== undefined &&
			after.state === "committed"
		) {
			return;
		}
		return conflict();
	} catch {
		return conflict();
	}
}
export function rootTransportHoldsAllocation(
	value: ExecutionRootTransportJournal | undefined,
): boolean {
	return (
		value !== undefined &&
		executionRootTransportJournalSchema.parse(value).state !== "committed"
	);
}

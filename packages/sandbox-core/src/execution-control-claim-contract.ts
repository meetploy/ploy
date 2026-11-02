import { z } from "zod";

import {
	ExecutionAuthorityError,
	executionCanonicalHash,
} from "./execution-authority.js";
import { currentAuthorizationSubjectSchema } from "./execution-proof-contract.js";

const id = z.string().regex(/^[A-Za-z0-9_.:-]{1,200}$/);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const revision = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const time = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

/** Bounded persisted replay metadata only. No secret payload, caller authority flag or effect permit. */
export const executionControlClaimSchema = z
	.object({
		id,
		action: currentAuthorizationSubjectSchema.shape.executionAction,
		scopeHash: hash,
		controllerInstanceId: id,
		rootBootId: id,
		requestHash: hash,
		/** NEW authenticated claim birth only; absence on historical passive metadata never backfills. */
		executionAssertionHash: hash.optional(),
		idempotencyKey: id,
		nonceHash: hash,
		planOperationId: id,
		planRevision: revision,
		planHash: hash,
		claimedAt: time,
		authorityExpiresAt: time,
		preClaimCasRevision: revision,
		claimCasRevision: revision,
		state: z.enum(["intent", "unknown", "committed"]),
		completedAt: time.optional(),
		receiptId: id.optional(),
		evidenceHash: hash.optional(),
		chunk: z
			.object({
				index: z.number().int().min(0).max(255),
				sha256: hash,
				encodedBytes: z.number().int().min(1).max(262144),
				manifestHash: hash,
			})
			.strict()
			.optional(),
	})
	.strict()
	.refine(
		(value) => {
			const final = value.state === "committed";
			return (
				value.claimCasRevision === value.preClaimCasRevision + 1 &&
				value.authorityExpiresAt > value.claimedAt &&
				value.authorityExpiresAt - value.claimedAt <= 30000 &&
				(value.action === "transfer-chunk") === (value.chunk !== undefined) &&
				(final
					? value.completedAt !== undefined &&
						value.completedAt >= value.claimedAt &&
						value.receiptId !== undefined &&
						value.evidenceHash !== undefined
					: value.completedAt === undefined &&
						value.receiptId === undefined &&
						value.evidenceHash === undefined)
			);
		},
		{ message: "Invalid durable control claim state" },
	);
export type ExecutionControlClaim = z.infer<typeof executionControlClaimSchema>;

export const executionControlClaimsSchema = z
	.array(executionControlClaimSchema)
	.max(512)
	.refine(
		(values) => {
			const unique = (keys: string[]) => new Set(keys).size === keys.length;
			return (
				unique(values.map((value) => value.id)) &&
				unique(values.map((value) => value.nonceHash)) &&
				unique(values.map((value) => value.idempotencyKey)) &&
				unique(
					values.map(
						(value) => `${value.action}:${value.chunk?.index ?? "stage"}`,
					),
				) &&
				new Set(
					values.flatMap((value) =>
						value.chunk ? [value.chunk.manifestHash] : [],
					),
				).size <= 1
			);
		},
		{
			message:
				"Duplicate control nonce, idempotency key, stage or changed transfer manifest",
		},
	);

/** Only these exact slots can correspond to an authenticated fixed control. */
export const executionControlStage = {
	"bootstrap-pinned": "application-bootstrap",
	"transfer-chunk": null,
	restore: "restore",
	"install-current-auth": "auth",
	"start-restored": "start",
} as const;
export function assertExecutionControlClaimsTransition(
	before: readonly ExecutionControlClaim[],
	after: readonly ExecutionControlClaim[],
	beforeCas: number,
	afterCas: number,
): void {
	const invalid = (): never => {
		throw new ExecutionAuthorityError("EXECUTION_CONTROL_CLAIM_CONFLICT");
	};
	const previous = executionControlClaimsSchema.parse(before),
		next = executionControlClaimsSchema.parse(after);
	if (next.length < previous.length || next.length > previous.length + 1) {
		return invalid();
	}
	let changed = 0;
	for (const [index, old] of previous.entries()) {
		const current = next[index];
		if (!current) {
			return invalid();
		}
		const {
			state: _oldState,
			completedAt: _oldTime,
			receiptId: _oldReceipt,
			evidenceHash: _oldEvidence,
			...oldPins
		} = old;
		const {
			state: _newState,
			completedAt: _newTime,
			receiptId: _newReceipt,
			evidenceHash: _newEvidence,
			...newPins
		} = current;
		if (
			executionCanonicalHash("control-claim-pins", oldPins) !==
				executionCanonicalHash("control-claim-pins", newPins) ||
			(old.state === "unknown" && current.state === "intent")
		) {
			return invalid();
		}
		if (
			executionCanonicalHash("control-claim", old) !==
			executionCanonicalHash("control-claim", current)
		) {
			if (old.state === "committed") {
				return invalid();
			}
			changed++;
		}
	}
	if (changed > 1 || (next.length > previous.length && changed !== 0)) {
		return invalid();
	}
	if (next.length > previous.length) {
		const claim = next[next.length - 1];
		if (
			!claim ||
			claim.state !== "intent" ||
			claim.preClaimCasRevision !== beforeCas ||
			claim.claimCasRevision !== afterCas ||
			afterCas !== beforeCas + 1
		) {
			return invalid();
		}
	}
}

import { EmailSuppressionReason, sql, tables } from "@meetploy/db";

import type { AnyColumn, SQL } from "@meetploy/db";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Days a bounced address stays blocked before its sender can lift the block,
 * by how often it has bounced. After more bounces than listed here only
 * Ploy's admins can lift it.
 */
export const LIFT_WAIT_DAYS = [0, 7, 30] as const;

/** Blocks one organization can lift itself per UTC day. */
export const DAILY_LIFT_LIMIT = 20;

/**
 * Whether an organization can lift a block itself: now (`available`), from
 * `availableAt` on (`waiting`), or only through Ploy's support.
 */
export interface BlockLift {
	status: "available" | "waiting" | "support";
	availableAt: Date | null;
}

interface BlockRow {
	reason: EmailSuppressionReason;
	createdAt: Date;
	providerRefused: boolean;
	/** Bounces recorded with the address's lifted blocks, null without any. */
	priorBounces: number | null;
}

/**
 * When blocks of `email` after a bounce were last lifted, and after how many
 * bounces. Both are null for an address without such a lift.
 */
export function liftedBounces(email: AnyColumn | string): {
	liftedAt: SQL<Date | null>;
	bounces: SQL<number | null>;
} {
	const lift = tables.emailSuppressionLift;
	const from = sql`from ${lift} where ${lift.email} = ${email} and ${lift.reason} = ${EmailSuppressionReason.BOUNCE}`;
	return {
		liftedAt: sql`(select max(${lift.createdAt}) ${from})`,
		bounces: sql`(select max(${lift.bounces}) ${from})`,
	};
}

/**
 * How often the address has bounced, this block included. A block the provider
 * raised from its own list, without trying the mailbox, adds none.
 */
export function bounceCount(row: BlockRow): number {
	if (row.reason !== EmailSuppressionReason.BOUNCE) {
		return 0;
	}
	return Math.max(1, (row.priorBounces ?? 0) + (row.providerRefused ? 0 : 1));
}

export function blockLift(
	row: BlockRow & { bounces: number },
	now = new Date(),
): BlockLift {
	const days =
		row.reason === EmailSuppressionReason.BOUNCE
			? LIFT_WAIT_DAYS[row.bounces - 1]
			: undefined;
	if (days === undefined) {
		return { status: "support", availableAt: null };
	}
	// The wait for this number of bounces was already served before the last
	// lift, and the mailbox was not tried since.
	const availableAt = new Date(
		row.createdAt.getTime() + (row.providerRefused ? 0 : days * DAY_MS),
	);
	return availableAt > now
		? { status: "waiting", availableAt }
		: { status: "available", availableAt: null };
}

import { bounceCount, DAILY_LIFT_LIMIT, liftedBounces } from "@/block-lift.js";
import { EmailError } from "@/errors.js";
import { emailProvider } from "@/providers/index.js";
import { listBlockedAddresses } from "@/reputation.js";

import {
	and,
	db,
	desc,
	EmailSuppressionReason,
	eq,
	gte,
	inArray,
	lte,
	sql,
	tables,
} from "@meetploy/db";
import { latestTimeSql } from "@meetploy/db/anonymous-rows";
import { logger } from "@meetploy/logger";

import type { BlockedAddress } from "@/reputation.js";

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
type LiftRow = typeof tables.emailSuppressionLift.$inferSelect;

export interface LiftActor {
	userId: string;
	/** Authenticated with an API token instead of a browser session. */
	viaToken: boolean;
}

export interface SuppressionLift
	extends Omit<LiftRow, "organizationId" | "projectId" | "userId"> {
	organizationId: string | null;
	projectId: string | null;
	projectName: string | null;
	userId: string | null;
	userEmail: string | null;
}

/** An `email_suppression` row as Ploy's admins see it. */
export interface AdminBlock {
	id: string;
	email: string;
	organizationId: string | null;
	organizationName: string | null;
	reason: EmailSuppressionReason;
	detail: string | null;
	createdAt: Date;
	bounces: number;
}

function normalizeAddress(email: string): string {
	return email.trim().toLowerCase();
}

/** Log fields of a failure. Messages of either side can quote the address. */
function failure(error: unknown): { errorName: string; errorCode?: string } {
	const cause = error instanceof Error ? (error.cause ?? error) : error;
	return {
		errorName: error instanceof Error ? error.name : typeof error,
		...(cause && typeof cause === "object" && "code" in cause
			? { errorCode: String(cause.code) }
			: {}),
	};
}

function liftFailed(): EmailError {
	return new EmailError(
		"lift_failed",
		"The block could not be lifted and is still in place. Try again.",
	);
}

function notBlocked(): EmailError {
	return new EmailError("not_blocked", "This address is not blocked.");
}

function supportOnly(): EmailError {
	return new EmailError(
		"lift_not_allowed",
		"Only Ploy support can lift this block. Contact support.",
	);
}

function formatUtc(date: Date): string {
	return `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/**
 * Serializes changes to an address's blocks with the delivery events that
 * write them. Always taken in sorted order, after an organization's lock.
 */
export async function lockAddresses(
	tx: Transaction,
	emails: string[],
): Promise<void> {
	for (const email of [...new Set(emails)].sort()) {
		await tx.execute(
			sql`select pg_advisory_xact_lock(hashtextextended(${`email-suppression:${email}`}, 0))`,
		);
	}
}

async function findOwnBlock(
	organizationId: string,
	email: string,
	database: Pick<typeof db, "select"> = db,
): Promise<BlockedAddress> {
	const { addresses } = await listBlockedAddresses(organizationId, {
		email,
		database,
	});
	// With a complaint or manual block of its own, every row says so.
	const block =
		addresses.find((row) => row.reason === EmailSuppressionReason.BOUNCE) ??
		addresses[0];
	if (!block) {
		throw notBlocked();
	}
	if (block.lift.status === "support") {
		throw supportOnly();
	}
	if (block.lift.availableAt) {
		throw new EmailError(
			"lift_not_yet",
			`This address bounced again after its block was lifted. The block can be lifted from ${formatUtc(block.lift.availableAt)}.`,
			block.lift.availableAt,
		);
	}
	return block;
}

async function assertDailyLimit(
	organizationId: string,
	database: Pick<typeof db, "select"> = db,
): Promise<void> {
	const today = new Date();
	today.setUTCHours(0, 0, 0, 0);
	const lift = tables.emailSuppressionLift;
	const [row] = await database
		.select({ count: sql<number>`count(*)::int` })
		.from(lift)
		.where(
			and(
				eq(lift.organizationId, organizationId),
				eq(lift.admin, false),
				gte(lift.createdAt, today),
			),
		);
	if ((row?.count ?? 0) >= DAILY_LIFT_LIMIT) {
		const tomorrow = new Date(today.getTime() + 24 * 60 * 60 * 1000);
		throw new EmailError(
			"lift_limit_reached",
			`An organization can lift at most ${String(DAILY_LIFT_LIMIT)} blocks per day. The next one can be lifted from ${formatUtc(tomorrow)}.`,
			tomorrow,
		);
	}
}

/**
 * Takes the address off the provider's list. This comes before Ploy's row is
 * deleted: the other way round, an email sent in between would be dropped by
 * the provider and come back as another bounce.
 */
async function removeAtProvider(email: string, admin: boolean): Promise<void> {
	const provider = emailProvider();
	try {
		if (!admin) {
			const entry = await provider.getSuppression(email);
			// The provider keeps one entry for all senders, so removing it would
			// also undo what a complaint about someone else's email asked for.
			if (entry?.reason === "complaint") {
				throw supportOnly();
			}
		}
		await provider.removeSuppression(email);
	} catch (error) {
		if (error instanceof EmailError) {
			throw error;
		}
		logger.error("Could not lift an email block at the provider", {
			provider: provider.name,
			...failure(error),
		});
		throw liftFailed();
	}
}

/** Deletes the row and writes its audit entry, or does neither. */
async function replaceWithLift(
	tx: Transaction,
	block: Pick<BlockedAddress, "id" | "bounces" | "projectId">,
	audit: { organizationId: string | null; admin: boolean; actor: LiftActor },
): Promise<LiftRow> {
	const [row] = await tx
		.delete(tables.emailSuppression)
		.where(eq(tables.emailSuppression.id, block.id))
		.returning();
	if (!row) {
		throw notBlocked();
	}
	const [lift] = await tx
		.insert(tables.emailSuppressionLift)
		.values({
			email: row.email,
			organizationId: audit.organizationId,
			projectId: block.projectId,
			userId: audit.actor.userId,
			admin: audit.admin,
			viaToken: audit.actor.viaToken,
			reason: row.reason,
			detail: row.detail,
			blockedAt: row.createdAt,
			bounces: block.bounces,
		})
		.returning();
	return lift;
}

async function commitLift(
	run: (tx: Transaction) => Promise<LiftRow>,
): Promise<LiftRow> {
	let lift: LiftRow;
	try {
		lift = await db.transaction(run);
	} catch (error) {
		if (error instanceof EmailError) {
			throw error;
		}
		// The provider's list is already clear, which a second try accepts.
		logger.error("Could not record a lifted email block", failure(error));
		throw liftFailed();
	}
	logger.info("Lifted an email block", {
		liftId: lift.id,
		organizationId: lift.organizationId,
		projectId: lift.projectId,
		userId: lift.userId,
		admin: lift.admin,
		viaToken: lift.viaToken,
		reason: lift.reason,
		bounces: lift.bounces,
	});
	return lift;
}

/**
 * Lifts the block a bounce of the organization's own email put on an address,
 * for every sender. An address that is not blocked, or only because of other
 * organizations' email, gets the same `not_blocked` answer. The caller checks
 * that the actor manages the organization.
 */
export async function liftOwnBlock(
	organizationId: string,
	address: string,
	actor: LiftActor,
): Promise<SuppressionLift> {
	const email = normalizeAddress(address);
	const seen = await findOwnBlock(organizationId, email);
	await assertDailyLimit(organizationId);
	await removeAtProvider(email, false);

	const lift = await commitLift(async (tx) => {
		// One organization's lifts wait for each other, so parallel requests
		// cannot pass the daily limit together.
		await tx.execute(
			sql`select pg_advisory_xact_lock(hashtextextended(${`email-lift:${organizationId}`}, 0))`,
		);
		await lockAddresses(tx, [email]);
		const block = await findOwnBlock(organizationId, email, tx);
		if (block.id !== seen.id) {
			// Lifted and blocked again meanwhile: the provider may list it anew.
			throw liftFailed();
		}
		await assertDailyLimit(organizationId, tx);
		return await replaceWithLift(tx, block, {
			organizationId,
			admin: false,
			actor,
		});
	});
	return await loadLift(lift.id);
}

/**
 * Lifts any block for a Ploy admin: the platform-wide one, or with an
 * organization its complaint or manual block. No waiting time or daily limit
 * applies, but the lift counts for the address like any other.
 */
export async function liftBlockAsAdmin(
	address: string,
	organizationId: string | null,
	actor: LiftActor,
): Promise<SuppressionLift> {
	const email = normalizeAddress(address);
	const find = async (database: Pick<typeof db, "select">) => {
		const block = (await adminBlocks(email, database)).find(
			(row) => row.organizationId === organizationId,
		);
		if (!block) {
			throw notBlocked();
		}
		return block;
	};
	const seen = await find(db);
	await removeAtProvider(email, true);

	const lift = await commitLift(async (tx) => {
		await lockAddresses(tx, [email]);
		const block = await find(tx);
		if (block.id !== seen.id) {
			throw liftFailed();
		}
		return await replaceWithLift(
			tx,
			{ ...block, projectId: null },
			{ organizationId, admin: true, actor },
		);
	});
	return await loadLift(lift.id);
}

async function adminBlocks(
	email: string,
	database: Pick<typeof db, "select"> = db,
): Promise<AdminBlock[]> {
	const suppression = tables.emailSuppression;
	const rows = await database
		.select({
			id: suppression.id,
			email: suppression.email,
			organizationId: suppression.organizationId,
			organizationName: tables.organization.name,
			reason: suppression.reason,
			detail: suppression.detail,
			createdAt: suppression.createdAt,
			providerRefused: suppression.providerRefused,
			priorBounces: liftedBounces(email).bounces,
		})
		.from(suppression)
		.leftJoin(
			tables.organization,
			eq(tables.organization.id, suppression.organizationId),
		)
		.where(eq(suppression.email, email))
		.orderBy(desc(suppression.createdAt), desc(suppression.id));
	return rows.map(({ providerRefused, priorBounces, ...row }) => ({
		...row,
		bounces: bounceCount({ ...row, providerRefused, priorBounces }),
	}));
}

/** Everything Ploy's admins see about an address: its blocks and past lifts. */
export async function findBlocksAsAdmin(
	address: string,
): Promise<{ blocks: AdminBlock[]; lifts: SuppressionLift[] }> {
	const email = normalizeAddress(address);
	const [blocks, lifts] = await Promise.all([
		adminBlocks(email),
		db.query.emailSuppressionLift.findMany({
			where: { email: { eq: email } },
			orderBy: { createdAt: "desc", id: "desc" },
			limit: 100,
			with: liftDetails,
		}),
	]);
	return { blocks, lifts: lifts.map(serializeLift) };
}

const liftDetails = {
	project: { columns: { name: true } },
	user: { columns: { email: true } },
} as const;

function serializeLift({
	project,
	user,
	...lift
}: LiftRow & {
	project: { name: string } | null;
	user: { email: string } | null;
}): SuppressionLift {
	return {
		...lift,
		projectName: project?.name ?? null,
		userEmail: user?.email ?? null,
	};
}

async function loadLift(id: string): Promise<SuppressionLift> {
	const lift = await db.query.emailSuppressionLift.findFirst({
		where: { id: { eq: id } },
		with: liftDetails,
	});
	if (!lift) {
		throw new Error("The recorded email block lift is missing");
	}
	return serializeLift(lift);
}

/** The organization's lifted blocks, newest first. */
export async function listSuppressionLifts(
	organizationId: string,
	{
		limit = 100,
		offset = 0,
		projectId,
	}: { limit?: number; offset?: number; projectId?: string } = {},
): Promise<{ total: number; lifts: SuppressionLift[] }> {
	const lift = tables.emailSuppressionLift;
	const [lifts, [count]] = await Promise.all([
		db.query.emailSuppressionLift.findMany({
			where: {
				organizationId: { eq: organizationId },
				...(projectId ? { projectId: { eq: projectId } } : {}),
			},
			orderBy: { createdAt: "desc", id: "desc" },
			limit,
			offset,
			with: liftDetails,
		}),
		db
			.select({ total: sql<number>`count(*)::int` })
			.from(lift)
			.where(
				and(
					eq(lift.organizationId, organizationId),
					projectId ? eq(lift.projectId, projectId) : undefined,
				),
			),
	]);
	return { total: count?.total ?? 0, lifts: lifts.map(serializeLift) };
}

/**
 * Of the messages an event is about, the recipients whose block of the same
 * kind was lifted after the message was sent. Both times are database times,
 * and no message can be sent while the block is in place, so this separates
 * late events from new ones exactly. An email stored under its full hour counts
 * as sent after a lift in that hour: the address is rather blocked once more
 * than emailed for longer. Call it with the addresses locked.
 */
export async function liftedSinceSent(
	tx: Transaction,
	messageIds: string[],
	reason: EmailSuppressionReason,
	organizationId: string | null,
): Promise<Set<string>> {
	const lift = tables.emailSuppressionLift;
	const message = tables.emailMessage;
	const rows = await tx
		.selectDistinct({ email: message.toAddress })
		.from(message)
		.innerJoin(
			lift,
			and(
				eq(lift.email, message.toAddress),
				lte(latestTimeSql(message.createdAt), lift.createdAt),
			),
		)
		.where(
			and(
				inArray(message.id, messageIds),
				eq(lift.reason, reason),
				organizationId ? eq(lift.organizationId, organizationId) : undefined,
			),
		);
	return new Set(rows.map((row) => row.email));
}

/**
 * The provider lists an address by itself when an email to it bounces, also
 * for a late event Ploy ignores. Undoes that, but only if this very message
 * caused the entry. Never throws: while the entry stays, the next email comes
 * back as refused by the provider and is not counted as another bounce.
 */
export async function forgetLateSuppression(
	email: string,
	providerMessageId: string,
): Promise<void> {
	const provider = emailProvider();
	try {
		const entry = await provider.getSuppression(email);
		if (entry?.messageId === providerMessageId) {
			await provider.removeSuppression(email);
		}
	} catch (error) {
		logger.warn("Could not undo a late suppression at the provider", {
			provider: provider.name,
			...failure(error),
		});
	}
}

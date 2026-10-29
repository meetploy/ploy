import { createHash } from "node:crypto";

import { parseMailbox } from "@/addresses.js";
import {
	getDeliveryFailureSender,
	inboxEmailDomain,
	SES_BOUNCE_WINDOW_MS,
} from "@/config.js";
import { isReceivingDomain } from "@/domains.js";
import { emailProvider } from "@/providers/index.js";
import { consumeDailyQuota, consumeRecipientQuota } from "@/quotas.js";

import { redisClient } from "@meetploy/cache";
import {
	and,
	db,
	eq,
	inArray,
	lte,
	sql,
	tables,
	EmailAccessStatus,
	EmailDomainStatus,
	EmailInboundStatus,
	EmailMessageStatus,
	EmailPurpose,
	OrganizationRole,
	OrganizationStatus,
	ProjectStatus,
} from "@meetploy/db";
import { untaggedEmailAddress } from "@meetploy/shared";

export type EmailNotificationDatabase = Pick<
	typeof db,
	"query" | "insert" | "update"
>;

/** SES SendBounce has no idempotency token: exactly-once dispatch is impossible.
 * Claim before calling SES, never reclaim sending rows, and retry only a definitive
 * pre-accept AWS throttle. A crash after claiming may lose a notice rather than
 * duplicate it; ambiguous network failures are terminal and intentionally generic.
 */
const MAX_AGE_MS = SES_BOUNCE_WINDOW_MS;
const MAX_ATTEMPTS = 5;
type Inbound = typeof tables.emailInbound.$inferSelect;
type Notice = typeof tables.emailDeliveryNotification.$inferSelect;
type FailureReason = "mailbox_missing" | "delivery_failed";

async function currentPolicy(
	row: Inbound,
	database: EmailNotificationDatabase = db,
	checkSending = true,
): Promise<boolean> {
	const org = await database.query.organization.findFirst({
		where: { id: row.organizationId, status: OrganizationStatus.ACTIVE },
		columns: { id: true },
	});
	if (!org) {
		return false;
	}
	if (checkSending) {
		const access = await database.query.emailAccess.findFirst({
			where: { organizationId: row.organizationId },
			columns: { status: true },
		});
		if (
			access?.status === EmailAccessStatus.SUSPENDED ||
			access?.status === EmailAccessStatus.REJECTED
		) {
			return false;
		}
	}
	if (row.projectId) {
		const project = await database.query.project.findFirst({
			where: {
				id: row.projectId,
				organizationId: row.organizationId,
				status: ProjectStatus.ACTIVE,
			},
			columns: { id: true },
		});
		if (!project) {
			return false;
		}
	}
	return true;
}

function fresh(date: Date | null): boolean {
	const age = date ? Date.now() - date.getTime() : Infinity;
	return age >= -60_000 && age < MAX_AGE_MS;
}

async function senderEligible(
	row: Inbound,
	reason: FailureReason,
	database: EmailNotificationDatabase = db,
): Promise<boolean> {
	if (
		!row.failureNotificationsAllowed ||
		!fresh(row.sesReceivedAt) ||
		!parseMailbox(row.envelopeFrom) ||
		!row.sesMessageId ||
		(reason === "mailbox_missing"
			? row.status !== EmailInboundStatus.DROPPED || row.projectId !== null
			: row.status !== EmailInboundStatus.FAILED) ||
		!(await currentPolicy(row, database))
	) {
		return false;
	}
	const recipient = parseMailbox(row.recipient);
	if (!recipient) {
		return false;
	}
	if (recipient.domain === inboxEmailDomain()) {
		if (!row.projectId) {
			return false;
		}
		return !!(await database.query.projectEmailBinding.findFirst({
			where: {
				projectId: row.projectId,
				inboxAddress: untaggedEmailAddress(recipient.address.toLowerCase()),
			},
			columns: { id: true },
		}));
	}
	const domain = await database.query.emailDomain.findFirst({
		where: {
			domain: recipient.domain,
			organizationId: row.organizationId,
			status: EmailDomainStatus.VERIFIED,
		},
	});
	return !!domain && isReceivingDomain(domain);
}

/** One sender failure per inbound recipient, regardless of subsequent reasons. */
export async function queueSenderFailure(
	inboundId: string,
	reason: FailureReason,
	database: EmailNotificationDatabase = db,
): Promise<void> {
	const row = await database.query.emailInbound.findFirst({
		where: { id: inboundId },
	});
	if (!row || !(await senderEligible(row, reason, database))) {
		return;
	}
	await database
		.insert(tables.emailDeliveryNotification)
		.values({
			organizationId: row.organizationId,
			projectId: row.projectId,
			inboundId,
			kind: "sender_failure",
			reason,
			dedupeKey: `sender_failure:${inboundId}`,
		})
		.onConflictDoNothing();
}

/** Call on the first handler failure; repeated calls do not extend the UTC-hour budget. */
export async function queueOwnerFailure(
	inboundId: string,
	database: EmailNotificationDatabase = db,
): Promise<void> {
	const row = await database.query.emailInbound.findFirst({
		where: { id: inboundId },
	});
	if (!row?.projectId || !(await currentPolicy(row, database, false))) {
		return;
	}
	if (
		await database.query.emailDeliveryNotification.findFirst({
			where: { inboundId, kind: "owner_alert" },
			columns: { id: true },
		})
	) {
		return;
	}
	await database
		.insert(tables.emailDeliveryNotification)
		.values({
			organizationId: row.organizationId,
			projectId: row.projectId,
			inboundId,
			kind: "owner_alert",
			dedupeKey: `owner_alert:${row.projectId}:${new Date().toISOString().slice(0, 13)}`,
		})
		.onConflictDoNothing();
}

async function unsuppressed(
	organizationId: string,
	recipients: string[],
): Promise<string[]> {
	if (!recipients.length) {
		return [];
	}
	const rows = await db.query.emailSuppression.findMany({
		where: {
			email: { in: recipients },
			OR: [{ organizationId: { isNull: true } }, { organizationId }],
		},
		columns: { email: true },
	});
	const blocked = new Set(rows.map((row) => row.email.toLowerCase()));
	return recipients.filter((recipient) => !blocked.has(recipient));
}

async function ownerRecipients(row: Inbound): Promise<string[]> {
	const memberships = await db.query.userOrganization.findMany({
		where: {
			organizationId: row.organizationId,
			role: { in: [OrganizationRole.OWNER, OrganizationRole.ADMIN] },
		},
		columns: { userId: true },
	});
	if (!memberships.length) {
		return [];
	}
	const users = await db.query.user.findMany({
		where: {
			id: { in: memberships.map((member) => member.userId) },
			emailVerified: true,
		},
		columns: { email: true },
	});
	// Never accept addresses from worker input, original mail, or notification payloads.
	return [
		...new Set(
			users.flatMap((user) => {
				const mailbox = parseMailbox(user.email);
				return mailbox ? [mailbox.address.toLowerCase()] : [];
			}),
		),
	]
		.sort()
		.slice(0, 50);
}

async function account(row: Inbound, recipients: string[]): Promise<boolean> {
	// Failure reports must not consume (or be blocked by) the application's sending budget.
	if (
		!(await consumeDailyQuota(
			row.projectId ?? row.organizationId,
			"delivery-notifications",
			500,
			recipients.length,
		))
	) {
		return false;
	}
	for (const recipient of recipients) {
		if (
			!(await consumeRecipientQuota(
				`delivery-notifications:${row.organizationId}`,
				recipient,
			))
		) {
			return false;
		}
	}
	return true;
}

// Hard anti-backscatter budgets, unlike ordinary transactional-email quotas,
// fail closed. Hash the authenticated source; never store it in Redis keys.
async function reserveSenderSlot(
	row: Inbound,
	noticeId: string,
): Promise<"allowed" | "limited" | "busy"> {
	const source = parseMailbox(row.envelopeFrom)!.address.toLowerCase();
	const hash = createHash("sha256").update(source).digest("hex");
	const now = new Date().toISOString();
	try {
		const result = Number(
			await redisClient.eval(
				`
local org = tonumber(redis.call('GET', KEYS[1]) or '0')
local source = tonumber(redis.call('GET', KEYS[2]) or '0')
if org >= 1000 or source >= 10 then return -1 end
if not redis.call('SET', KEYS[3], ARGV[1], 'PX', 1100, 'NX') then return 0 end
if redis.call('INCR', KEYS[1]) == 1 then redis.call('EXPIRE', KEYS[1], 86400) end
if redis.call('INCR', KEYS[2]) == 1 then redis.call('EXPIRE', KEYS[2], 3600) end
return 1`,
				3,
				`email:dsn:org:${row.organizationId}:${now.slice(0, 10)}`,
				`email:dsn:source:${hash}:${now.slice(0, 13)}`,
				"email:delivery-failure:global-slot",
				noticeId,
			),
		);
		return result === 1 ? "allowed" : result === -1 ? "limited" : "busy";
	} catch {
		return "busy";
	}
}

async function patch(
	id: string,
	values: Partial<typeof tables.emailDeliveryNotification.$inferInsert>,
) {
	await db
		.update(tables.emailDeliveryNotification)
		.set(values)
		.where(eq(tables.emailDeliveryNotification.id, id));
}

function definitiveThrottle(error: unknown): boolean {
	if (!error || typeof error !== "object") {
		return false;
	}
	const value = error as {
		name?: string;
		$metadata?: { httpStatusCode?: number; attempts?: number };
	};
	// Require an AWS response, not a retryable/network flag or an arbitrary error name.
	return (
		["Throttling", "ThrottlingException", "TooManyRequestsException"].includes(
			value.name ?? "",
		) &&
		[400, 429].includes(value.$metadata?.httpStatusCode ?? 0) &&
		(value.$metadata?.attempts ?? 1) === 1
	);
}

async function dispatch(notice: Notice): Promise<void> {
	const row = await db.query.emailInbound.findFirst({
		where: { id: notice.inboundId },
	});
	if (
		!row ||
		(notice.kind === "owner_alert" && !row.projectId) ||
		row.organizationId !== notice.organizationId ||
		row.projectId !== notice.projectId ||
		!fresh(notice.createdAt) ||
		notice.attempts >= MAX_ATTEMPTS ||
		!(await currentPolicy(row, db, notice.kind === "sender_failure"))
	) {
		await patch(notice.id, {
			status: "suppressed",
			lastError: "notification_ineligible",
		});
		return;
	}
	const provider = emailProvider();
	const sender = notice.kind === "sender_failure";
	if (
		sender &&
		(!(await senderEligible(row, notice.reason ?? "delivery_failed")) ||
			!provider.sendBounce)
	) {
		await patch(notice.id, {
			status: "suppressed",
			lastError: "sender_notification_ineligible",
		});
		return;
	}
	const recipients = await unsuppressed(
		row.organizationId,
		sender
			? [parseMailbox(row.envelopeFrom)!.address.toLowerCase()]
			: row.projectId
				? await ownerRecipients(row)
				: [],
	);
	if (!recipients.length) {
		await patch(notice.id, {
			status: "suppressed",
			lastError: "no_eligible_recipients",
		});
		return;
	}
	// Reserve budgets and the sender slot atomically, so an exhausted source cannot starve other notices.
	if (sender) {
		const reservation = await reserveSenderSlot(row, notice.id);
		if (reservation === "limited") {
			await patch(notice.id, {
				status: "suppressed",
				lastError: "sender_notification_rate_limited",
			});
			return;
		}
		if (reservation !== "allowed") {
			return;
		}
	} else {
		try {
			if (
				(await redisClient.set(
					"email:delivery-failure:global-slot",
					notice.id,
					"PX",
					1100,
					"NX",
				)) !== "OK"
			) {
				return;
			}
		} catch {
			return;
		}
	}
	if (!(await account(row, recipients))) {
		await patch(notice.id, {
			status: "suppressed",
			lastError: "notification_quota_exceeded",
		});
		return;
	}
	const [claimed] = await db
		.update(tables.emailDeliveryNotification)
		.set({
			status: "sending",
			attempts: sql`${tables.emailDeliveryNotification.attempts} + 1`,
			lastError: null,
		})
		.where(
			and(
				eq(tables.emailDeliveryNotification.id, notice.id),
				eq(tables.emailDeliveryNotification.status, "pending"),
				lte(tables.emailDeliveryNotification.nextAttemptAt, new Date()),
			),
		)
		.returning();
	if (!claimed) {
		return;
	}
	const fromAddress = getDeliveryFailureSender();
	const subject = sender
		? "Email delivery failed"
		: "Email handler delivery needs attention";
	// Do not attach inboundId: these notifications must not recursively notify on bounce.
	const history = await db
		.insert(tables.emailMessage)
		.values(
			recipients.map((toAddress) => ({
				organizationId: row.organizationId,
				projectId: row.projectId,
				purpose: EmailPurpose.WORKER,
				fromAddress,
				toAddress,
				subject,
				status: EmailMessageStatus.FAILED,
			})),
		)
		.returning({ id: tables.emailMessage.id });
	let messageId: string;
	try {
		if (sender) {
			({ messageId } = await provider.sendBounce!({
				originalMessageId: row.sesMessageId,
				recipient: row.recipient,
				bounceSender: fromAddress,
				reason: notice.reason ?? "delivery_failed",
			}));
		} else {
			// Fixed platform URL and opaque project ID only; no original subject/body/error/address.
			const dashboard = new URL(
				`/dashboard/${encodeURIComponent(row.organizationId)}/email`,
				process.env.UI_URL ?? "https://meetploy.com",
			);
			const text = `An email handler delivery failed. Review your project in the dashboard: ${dashboard}`;
			({ messageId } = await provider.send({
				disableRetries: true,
				from: fromAddress,
				to: recipients,
				cc: [],
				bcc: [],
				subject,
				text,
				html: "",
				purpose: EmailPurpose.WORKER,
				// Platform identity is not associated with each organization's SES tenant.
				tenant: null,
				tags: {
					organization: row.organizationId,
					project: row.projectId!,
					purpose: EmailPurpose.WORKER,
				},
			}));
		}
	} catch (error) {
		const retry =
			definitiveThrottle(error) &&
			claimed.attempts < MAX_ATTEMPTS &&
			fresh(row.sesReceivedAt ?? notice.createdAt);
		await patch(notice.id, {
			status: retry ? "pending" : "failed",
			lastError: retry ? "provider_throttled" : "provider_outcome_uncertain",
			nextAttemptAt: new Date(
				Date.now() + Math.min(300000, 1000 * 2 ** claimed.attempts),
			),
		});
		return;
	}
	// Persist success separately from the provider catch: a DB failure after acceptance
	// must NEVER turn a successfully accepted call back into retryable pending work.
	await patch(notice.id, {
		status: "sent",
		providerMessageId: messageId,
		sentAt: new Date(),
	});
	await db
		.update(tables.emailMessage)
		.set({ status: EmailMessageStatus.SENT, providerMessageId: messageId })
		.where(
			inArray(
				tables.emailMessage.id,
				history.map((item) => item.id),
			),
		);
}

/** Pending only. Sending rows deliberately remain uncertain forever after a crash. */
export async function processEmailDeliveryNotifications(): Promise<void> {
	const notices = await db.query.emailDeliveryNotification.findMany({
		where: { status: "pending", nextAttemptAt: { lte: new Date() } },
		orderBy: { nextAttemptAt: "asc" },
		limit: 25,
	});
	for (const notice of notices) {
		await dispatch(notice);
	}
}

import { parseMailbox } from "@/addresses.js";
import { platformEmailDomain } from "@/config.js";
import {
	organizationNotificationRecipients,
	unsuppressedEmailRecipients,
} from "@/notification-recipients.js";
import { emailProvider } from "@/providers/index.js";

import { db, EmailPurpose, sql, tables } from "@meetploy/db";
import {
	ERROR_ALERT_SOURCE_LABELS,
	errorAlertDay,
	errorAlertMessageText,
	MAX_ERROR_ALERT_RECIPIENTS,
} from "@meetploy/shared";

import type {
	EmailAlertChannelConfig,
	ErrorAlertSource,
} from "@meetploy/shared";

/** Issues listed one by one in a digest; the rest are counted. */
export const ERROR_ALERT_DIGEST_ISSUES = 10;

const MAX_VALUE_CHARS = 300;

/**
 * Who an email channel notifies: the chosen members who still belong to the
 * organization and have a verified address, or its owners when none are
 * chosen. Never an address typed in, and never one that bounced or complained.
 */
export async function errorAlertRecipients(
	organizationId: string,
	config: EmailAlertChannelConfig,
): Promise<string[]> {
	let recipients: string[];
	if (config.recipientUserIds.length === 0) {
		recipients = await organizationNotificationRecipients(organizationId);
	} else {
		const memberships = await db.query.userOrganization.findMany({
			where: {
				organizationId,
				userId: {
					in: config.recipientUserIds.slice(0, MAX_ERROR_ALERT_RECIPIENTS),
				},
			},
			columns: { userId: true },
		});
		const users = memberships.length
			? await db.query.user.findMany({
					where: {
						id: { in: memberships.map((member) => member.userId) },
						emailVerified: true,
					},
					columns: { email: true },
				})
			: [];
		recipients = [
			...new Set(
				users.flatMap((user) => {
					const mailbox = parseMailbox(user.email);
					return mailbox ? [mailbox.address.toLowerCase()] : [];
				}),
			),
		].sort();
	}
	return await unsuppressedEmailRecipients(organizationId, recipients);
}

/**
 * Takes one of the channel's notifications for the UTC day, atomically. Null
 * when the day's limit is used up, so overlapping runs can never exceed it.
 */
export async function reserveErrorAlertSend(
	channelId: string,
	dailyLimit: number,
	now: Date,
): Promise<{ day: string; sent: number } | null> {
	const day = errorAlertDay(now);
	const usage = tables.projectAlertUsage;
	const [row] = await db
		.insert(usage)
		.values({ channelId, day, sent: 1 })
		.onConflictDoUpdate({
			target: [usage.channelId, usage.day],
			set: { sent: sql`${usage.sent} + 1`, updatedAt: now },
			setWhere: sql`${usage.sent} < ${dailyLimit}`,
		})
		.returning({ sent: usage.sent });
	return row ? { day, sent: row.sent } : null;
}

/** Gives back a reserved notification whose send definitely failed. */
export async function releaseErrorAlertSend(
	channelId: string,
	day: string,
): Promise<void> {
	const usage = tables.projectAlertUsage;
	await db
		.update(usage)
		.set({ sent: sql`greatest(${usage.sent} - 1, 0)` })
		.where(sql`${usage.channelId} = ${channelId} and ${usage.day} = ${day}`);
}

/** Notifications the channel used on `now`'s UTC day. */
export async function errorAlertsSentToday(
	channelId: string,
	now: Date,
): Promise<number> {
	const row = await db.query.projectAlertUsage.findFirst({
		where: { channelId, day: errorAlertDay(now) },
		columns: { sent: true },
	});
	return row?.sent ?? 0;
}

export interface ErrorAlertDigestIssue {
	type: string | null;
	value: string;
	context: string | null;
	culprit: string | null;
	path: string | null;
	firstSeenAt: Date;
	/** The app's own code when omitted. */
	source?: ErrorAlertSource;
}

export interface ErrorAlertDigest {
	organizationId: string;
	projectId: string;
	projectName: string;
	issues: ErrorAlertDigestIssue[];
	/** New issues the daily limit kept out of email since the previous alert. */
	suppressedCount: number;
	/** This email's number among the channel's sends today, and the limit. */
	sentToday: number;
	dailyLimit: number;
	test?: boolean;
}

function truncate(value: string, length: number): string {
	const singleLine = value.replace(/\s+/g, " ").trim();
	return singleLine.length > length
		? `${singleLine.slice(0, length - 1)}…`
		: singleLine;
}

function plural(count: number, word: string): string {
	return `${count.toLocaleString("en-US")} ${word}${count === 1 ? "" : "s"}`;
}

/**
 * A plain-text digest. Error messages come from the customer's code and can
 * hold anything, so the alert is never rendered as HTML.
 */
export function composeErrorAlertEmail(digest: ErrorAlertDigest): {
	subject: string;
	text: string;
} {
	const base = process.env.UI_URL ?? "https://meetploy.com";
	const errorsPage = new URL(
		`/dashboard/${encodeURIComponent(digest.organizationId)}/${encodeURIComponent(digest.projectId)}/errors`,
		base,
	);
	const issuesUrl = `${errorsPage.toString()}?tab=issues`;
	const settingsUrl = `${errorsPage.toString()}?tab=alerts`;
	const [first] = digest.issues;
	const project = truncate(digest.projectName, 80);

	const subject = digest.test
		? `[${project}] Test error alert`
		: digest.issues.length === 1 && first
			? `[${project}] New error: ${truncate(errorAlertMessageText(first), 120)}`
			: `[${project}] ${plural(digest.issues.length, "new error")}`;

	const lines: string[] = [];
	if (digest.test) {
		lines.push(
			`This is a test of the error alerts for ${project}. New errors will be reported to this address like the example below.`,
			"",
		);
	} else {
		lines.push(
			`${project} started throwing ${digest.issues.length === 1 ? "a new error" : plural(digest.issues.length, "new error")}:`,
			"",
		);
	}

	for (const issue of digest.issues.slice(0, ERROR_ALERT_DIGEST_ISSUES)) {
		lines.push(`- ${truncate(errorAlertMessageText(issue), MAX_VALUE_CHARS)}`);
		if (issue.culprit) {
			lines.push(`  at ${truncate(issue.culprit, 160)}`);
		}
		if (issue.path) {
			lines.push(`  path ${truncate(issue.path, 160)}`);
		}
		if (issue.source && issue.source !== "worker") {
			lines.push(`  source ${ERROR_ALERT_SOURCE_LABELS[issue.source]}`);
		}
		lines.push(`  first seen ${issue.firstSeenAt.toISOString()}`);
		lines.push("");
	}
	const more = digest.issues.length - ERROR_ALERT_DIGEST_ISSUES;
	if (more > 0) {
		lines.push(`…and ${plural(more, "more new error")}.`, "");
	}

	lines.push(`View the errors: ${issuesUrl}`, "");

	if (digest.suppressedCount > 0) {
		lines.push(
			`${plural(digest.suppressedCount, "other new error")} ${digest.suppressedCount === 1 ? "was" : "were"} not emailed because the daily alert limit was reached. ${digest.suppressedCount === 1 ? "It is" : "They are"} listed in the dashboard.`,
			"",
		);
	}
	if (digest.sentToday >= digest.dailyLimit) {
		lines.push(
			`This is alert ${digest.sentToday} of ${digest.dailyLimit} today. New errors until 00:00 UTC are recorded in the dashboard but not emailed.`,
			"",
		);
	}

	lines.push(
		"Each error is reported once. Change recipients, the daily limit, or ignore rules:",
		settingsUrl,
	);

	return { subject, text: lines.join("\n") };
}

export function errorAlertSender(): string {
	return (
		process.env.PLATFORM_EMAIL_FROM ??
		`Ploy <notifications@${platformEmailDomain()}>`
	);
}

/** Sends a digest from the platform sender. Throws what the provider threw. */
export async function sendErrorAlertEmail(
	digest: ErrorAlertDigest,
	recipients: string[],
): Promise<string> {
	const { subject, text } = composeErrorAlertEmail(digest);
	const { messageId } = await emailProvider().send({
		from: errorAlertSender(),
		to: recipients,
		cc: [],
		bcc: [],
		subject,
		text,
		html: "",
		purpose: EmailPurpose.AUTH,
		// A platform identity is not associated with a customer's SES tenant.
		tenant: null,
		tags: {
			organization: digest.organizationId,
			project: digest.projectId,
			purpose: EmailPurpose.AUTH,
		},
		// One send per reserved notification; a retry is decided by the caller.
		disableRetries: true,
	});
	return messageId;
}

/**
 * Whether a send failed in a way that guarantees nothing was delivered: the
 * provider answered with an error, or no connection was made. A timeout or a
 * dropped connection may have delivered the email, so it is not retried.
 */
export function isDefinitiveSendFailure(error: unknown): boolean {
	if (!error || typeof error !== "object") {
		return false;
	}
	const value = error as {
		code?: unknown;
		responseCode?: unknown;
		$metadata?: { httpStatusCode?: number };
	};
	const status = value.$metadata?.httpStatusCode ?? 0;
	if (status >= 400) {
		return true;
	}
	if (typeof value.responseCode === "number" && value.responseCode >= 400) {
		return true;
	}
	return (
		typeof value.code === "string" &&
		["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"].includes(value.code)
	);
}

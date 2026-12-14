import { parseMailbox } from "@/addresses.js";
import { platformEmailDomain } from "@/config.js";
import {
	organizationNotificationRecipients,
	unsuppressedEmailRecipients,
} from "@/notification-recipients.js";
import { emailProvider } from "@/providers/index.js";

import { db, EmailPurpose, OrganizationRole } from "@meetploy/db";
import { logger } from "@meetploy/logger";

import type { EmailReputation } from "@/reputation.js";

/** Ploy's instance admins, the same verified list that gates the admin app. */
export function platformAdminRecipients(): string[] {
	return [
		...new Set(
			(process.env.ADMIN_FULL_ACCESS_EMAILS ?? "").split(",").flatMap((raw) => {
				const mailbox = parseMailbox(raw.trim());
				return mailbox ? [mailbox.address.toLowerCase()] : [];
			}),
		),
	]
		.sort()
		.slice(0, 50);
}

function percent(rate: number | null, digits: number): string {
	return rate === null ? "n/a" : `${(rate * 100).toFixed(digits)}%`;
}

async function deliver(
	organizationId: string,
	to: string[],
	subject: string,
	text: string,
): Promise<void> {
	if (!to.length) {
		return;
	}
	await emailProvider().send({
		from:
			process.env.PLATFORM_EMAIL_FROM ??
			`Ploy <notifications@${platformEmailDomain()}>`,
		to,
		cc: [],
		bcc: [],
		subject,
		text,
		html: "",
		purpose: EmailPurpose.AUTH,
		// A platform identity is not associated with a customer's SES tenant,
		// so a paused organization can still be told about the pause.
		tenant: null,
		tags: { organization: organizationId, purpose: EmailPurpose.AUTH },
		disableRetries: true,
	});
}

interface Notice {
	audience: "owners" | "admins";
	recipients: () => Promise<string[]>;
	subject: string;
	text: string;
}

function ownerRecipients(organizationId: string): Promise<string[]> {
	return organizationNotificationRecipients(organizationId, [
		OrganizationRole.OWNER,
		OrganizationRole.ADMIN,
	]).then((recipients) =>
		unsuppressedEmailRecipients(organizationId, recipients),
	);
}

async function organizationName(organizationId: string): Promise<string> {
	const organization = await db.query.organization
		.findFirst({
			where: { id: organizationId },
			columns: { name: true },
		})
		.catch(() => undefined);
	return organization?.name ?? organizationId;
}

function reputationCounts(reputation: EmailReputation): string {
	return `Since ${reputation.since.toISOString()}: ${reputation.sent} sent, ${reputation.bounced} bounced (${percent(reputation.bounceRate, 1)}, limit ${percent(reputation.maxBounceRate, 0)}), ${reputation.complained} marked as spam (${percent(reputation.complaintRate, 2)}, limit ${percent(reputation.maxComplaintRate, 2)}).`;
}

function dashboardUrl(organizationId: string): URL {
	return new URL(
		`/dashboard/${encodeURIComponent(organizationId)}/email`,
		process.env.UI_URL ?? "https://meetploy.com",
	);
}

function adminUrl(): URL {
	return new URL(
		"/email",
		process.env.ADMIN_URL ?? "https://admin.meetploy.com",
	);
}

/** Emails Ploy's admins about a platform-wide change an organization's email caused. */
export async function notifyPlatformAdmins(
	organizationId: string,
	subject: string,
	text: string,
): Promise<void> {
	await deliverNotices(organizationId, [
		{
			audience: "admins",
			recipients: async () => platformAdminRecipients(),
			subject: `[Ploy admin] ${subject}`,
			text,
		},
	]);
}

/** Sends each notice on its own, so one audience failing never blocks the other. */
async function deliverNotices(
	organizationId: string,
	notices: Notice[],
): Promise<void> {
	await Promise.all(
		notices.map(async ({ audience, recipients, subject, text }) => {
			try {
				await deliver(organizationId, await recipients(), subject, text);
			} catch {
				// Never log addresses or customer content.
				logger.warn("Could not send email reputation notice", {
					organizationId,
					audience,
				});
			}
		}),
	);
}

/**
 * Tells the organization's owners and admins, and Ploy's admins, that its
 * email sending was paused automatically. Called once per pause, by the
 * request that made the transition. Never throws: a lost notice must not
 * undo or retry the pause.
 */
export async function notifyEmailAccessSuspended(
	organizationId: string,
	reason: string,
	reputation: EmailReputation,
): Promise<void> {
	const name = await organizationName(organizationId);
	const counts = reputationCounts(reputation);

	const dashboard = dashboardUrl(organizationId);
	const ownerText = [
		`Ploy paused email sending for your organization "${name}": ${reason} over the last ${reputation.windowDays} days.`,
		`Sending pauses automatically when more than ${percent(reputation.maxBounceRate, 0)} of emails bounce or more than ${percent(reputation.maxComplaintRate, 2)} are marked as spam, so that email from Ploy keeps reaching inboxes.`,
		"While sending is paused, every email your projects send is refused. Nothing is queued, so nothing is sent later either.",
		counts,
		"What to do:",
		"- Review your bounce rate and the addresses Ploy no longer sends to.",
		"- Send only to addresses people entered and confirmed. Mistyped or invented addresses in sign-up forms are the most common cause of bounces.",
		"- Contact Ploy support to resume sending once the cause is fixed.",
		`Email settings: ${dashboard}`,
	].join("\n\n");

	const admin = adminUrl();
	const adminText = [
		`Ploy Email was paused automatically for "${name}" (${organizationId}): ${reason} over the last ${reputation.windowDays} days.`,
		counts,
		"The organization's owners and admins were told. Resuming it measures the rates from the moment of approval, so bounces that were already reviewed do not pause it again, and nothing warns or pauses it automatically for 7 days after.",
		`Review and resume: ${admin}`,
	].join("\n\n");

	const notices: Notice[] = [
		{
			audience: "owners",
			recipients: () => ownerRecipients(organizationId),
			subject: `Email sending is paused for ${name}`,
			text: ownerText,
		},
		{
			audience: "admins",
			recipients: async () => platformAdminRecipients(),
			subject: `[Ploy admin] Email paused for ${name}: ${reason}`,
			text: adminText,
		},
	];
	await deliverNotices(organizationId, notices);
}

/**
 * Warns the organization's owners and admins, and Ploy's admins, that its
 * bounce rate passed a warning level while sending still works. Called once
 * per level, by the request that raised it. Never throws.
 */
export async function notifyEmailBounceWarning(
	organizationId: string,
	level: number,
	reputation: EmailReputation,
): Promise<void> {
	const name = await organizationName(organizationId);
	const rate = percent(reputation.bounceRate, 1);
	const counts = reputationCounts(reputation);
	const ownerText = [
		`More than ${percent(level, 0)} of the emails your organization "${name}" sent over the last ${reputation.windowDays} days bounced (${rate}).`,
		`Your email is still being sent. Ploy pauses sending automatically once more than ${percent(reputation.maxBounceRate, 0)} of emails bounce, so that email from Ploy keeps reaching inboxes. While paused, every email your projects send is refused.`,
		counts,
		"What to do:",
		"- Review your bounce rate and the addresses Ploy no longer sends to.",
		"- Send only to addresses people entered and confirmed. Mistyped or invented addresses in sign-up forms are the most common cause of bounces.",
		`Email settings: ${dashboardUrl(organizationId)}`,
	].join("\n\n");
	const adminText = [
		`Ploy Email bounce rate for "${name}" (${organizationId}) passed the ${percent(level, 0)} warning level: ${rate} over the last ${reputation.windowDays} days. Sending pauses automatically above ${percent(reputation.maxBounceRate, 0)}.`,
		counts,
		"The organization's owners and admins were warned.",
		`Review: ${adminUrl()}`,
	].join("\n\n");
	await deliverNotices(organizationId, [
		{
			audience: "owners",
			recipients: () => ownerRecipients(organizationId),
			subject: `Email bounce rate warning for ${name}: ${rate}`,
			text: ownerText,
		},
		{
			audience: "admins",
			recipients: async () => platformAdminRecipients(),
			subject: `[Ploy admin] Email bounce rate ${rate} for ${name}`,
			text: adminText,
		},
	]);
}

/**
 * Tells the organization's owners and admins that a custom domain's DMARC
 * reports show every sender passing, so it can switch to `p=reject`. Called
 * once per domain. Never throws.
 */
export async function notifyDmarcReady(
	organizationId: string,
	domain: string,
	summary: { daysCovered: number; messages: number; sources: string[] },
): Promise<void> {
	const name = await organizationName(organizationId);
	const text = [
		`DMARC reports for ${domain} show that every service sending as the domain passes DMARC: ${summary.messages} messages over ${summary.daysCovered} days of reports.`,
		`Senders: ${summary.sources.join(", ")}.`,
		`You can now switch the domain's DMARC policy to reject, so receivers refuse mail that pretends to come from ${domain}. Review the report and switch in the email settings: ${dashboardUrl(organizationId)}`,
	].join("\n\n");
	await deliverNotices(organizationId, [
		{
			audience: "owners",
			recipients: () => ownerRecipients(organizationId),
			subject: `${domain} is ready for DMARC p=reject (${name})`,
			text,
		},
	]);
}

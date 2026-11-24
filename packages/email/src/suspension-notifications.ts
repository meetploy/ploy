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
	const organization = await db.query.organization
		.findFirst({
			where: { id: organizationId },
			columns: { name: true },
		})
		.catch(() => undefined);
	const name = organization?.name ?? organizationId;
	const counts = `Since ${reputation.since.toISOString()}: ${reputation.sent} sent, ${reputation.bounced} bounced (${percent(reputation.bounceRate, 1)}, limit ${percent(reputation.maxBounceRate, 0)}), ${reputation.complained} marked as spam (${percent(reputation.complaintRate, 2)}, limit ${percent(reputation.maxComplaintRate, 2)}).`;

	const dashboard = new URL(
		`/dashboard/${encodeURIComponent(organizationId)}/email`,
		process.env.UI_URL ?? "https://meetploy.com",
	);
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

	const admin = new URL(
		"/email",
		process.env.ADMIN_URL ?? "https://admin.meetploy.com",
	);
	const adminText = [
		`Ploy Email was paused automatically for "${name}" (${organizationId}): ${reason} over the last ${reputation.windowDays} days.`,
		counts,
		"The organization's owners and admins were told. Resuming it measures the rates from the moment of approval, so bounces that were already reviewed do not pause it again.",
		`Review and resume: ${admin}`,
	].join("\n\n");

	const notices = [
		{
			audience: "owners",
			recipients: () =>
				organizationNotificationRecipients(organizationId, [
					OrganizationRole.OWNER,
					OrganizationRole.ADMIN,
				]).then((recipients) =>
					unsuppressedEmailRecipients(organizationId, recipients),
				),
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
	await Promise.all(
		notices.map(async ({ audience, recipients, subject, text }) => {
			try {
				await deliver(organizationId, await recipients(), subject, text);
			} catch {
				// Never log addresses or customer content.
				logger.warn("Could not send email suspension notice", {
					organizationId,
					audience,
				});
			}
		}),
	);
}

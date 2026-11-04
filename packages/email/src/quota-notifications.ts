import { platformEmailDomain } from "@/config.js";
import {
	organizationNotificationRecipients,
	unsuppressedEmailRecipients,
} from "@/notification-recipients.js";
import { emailProvider } from "@/providers/index.js";

import { redisClient } from "@meetploy/cache";
import { db, EmailPurpose, OrganizationStatus } from "@meetploy/db";
import { logger } from "@meetploy/logger";

/** Internal only: bypass the exhausted sending budget, never accept caller-supplied recipients. */
export async function notifyEmailQuotaExceeded(
	organizationId: string,
	scope: "organization" | "project",
	limit: number,
): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const organization = await db.query.organization.findFirst({
			where: { id: organizationId, status: OrganizationStatus.ACTIVE },
			columns: { id: true },
		});
		if (!organization) {
			return;
		}
		const recipients = await unsuppressedEmailRecipients(
			organizationId,
			await organizationNotificationRecipients(organizationId),
		);
		if (!recipients.length) {
			return;
		}

		// One attempt per organization/UTC day across all projects, purposes and replicas.
		// Claim before dispatch: ambiguous provider failures must not cause an alert storm.
		const day = new Date().toISOString().slice(0, 10);
		const claimed = await Promise.race([
			redisClient.set(
				`email:quota-notice:${organizationId}:${day}`,
				"1",
				"EX",
				86400,
				"NX",
			),
			new Promise<null>((resolve) => {
				timer = setTimeout(() => resolve(null), 500);
			}),
		]);
		if (claimed !== "OK") {
			return;
		}
		const dashboard = new URL(
			`/dashboard/${encodeURIComponent(organizationId)}/email`,
			process.env.UI_URL ?? "https://meetploy.com",
		);
		const text = `Your ${scope}'s daily Ploy Email limit of ${limit} recipients has been reached. Additional emails exceeding this limit are blocked. The daily allowance resets at 00:00 UTC. Contact Ploy to request a higher limit. Review email settings: ${dashboard}`;
		await emailProvider().send({
			from:
				process.env.PLATFORM_EMAIL_FROM ??
				`Ploy <notifications@${platformEmailDomain()}>`,
			to: recipients,
			cc: [],
			bcc: [],
			subject: "Your Ploy Email daily limit has been reached",
			text,
			html: "",
			purpose: EmailPurpose.AUTH,
			// A platform identity is not associated with a customer's SES tenant.
			tenant: null,
			tags: { organization: organizationId, purpose: EmailPurpose.AUTH },
			disableRetries: true,
		});
	} catch {
		// Never log customer addresses/content, or replace the original quota rejection.
		logger.warn("Could not send email quota notification", { organizationId });
	} finally {
		if (timer) {
			clearTimeout(timer);
		}
	}
}

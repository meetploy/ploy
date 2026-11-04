import { parseMailbox } from "@/addresses.js";

import { db, OrganizationRole } from "@meetploy/db";

export async function unsuppressedEmailRecipients(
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

/** Recipients come only from verified organization memberships, never worker input. */
export async function organizationNotificationRecipients(
	organizationId: string,
	roles: OrganizationRole[] = [OrganizationRole.OWNER],
): Promise<string[]> {
	const memberships = await db.query.userOrganization.findMany({
		where: { organizationId, role: { in: roles } },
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

import { eq } from "drizzle-orm";

import {
	AUTH_BLOCKED_EMAIL_DOMAINS_SETTING_ID,
	DEFAULT_AUTH_BLOCKED_EMAIL_DOMAINS,
	parseBlockedEmailDomains,
	sanitizeBlockedEmailDomains,
} from "@meetploy/shared";

import { db } from "./db.js";
import { systemSetting } from "./schema.js";

/**
 * The platform-wide blocked registration domains Ploy Auth refuses for
 * projects that block disposable emails. Falls back to the starter list while
 * no list is stored.
 */
export async function getAuthBlockedEmailDomains(): Promise<string[]> {
	const row = await db.query.systemSetting.findFirst({
		where: { id: AUTH_BLOCKED_EMAIL_DOMAINS_SETTING_ID },
		columns: { value: true },
	});
	return (
		parseBlockedEmailDomains(row?.value) ?? [
			...DEFAULT_AUTH_BLOCKED_EMAIL_DOMAINS,
		]
	);
}

/**
 * Replace the blocked registration domains with what `update` derives from the
 * current list. The row is locked for the read-modify-write so two admins
 * editing at once cannot drop each other's change. Returns the stored list.
 */
export async function updateAuthBlockedEmailDomains(
	update: (current: string[]) => string[],
): Promise<string[]> {
	return await db.transaction(async (tx) => {
		await tx
			.insert(systemSetting)
			.values({
				id: AUTH_BLOCKED_EMAIL_DOMAINS_SETTING_ID,
				enabled: true,
				value: JSON.stringify(DEFAULT_AUTH_BLOCKED_EMAIL_DOMAINS),
			})
			.onConflictDoNothing({ target: systemSetting.id });
		const [row] = await tx
			.select({ value: systemSetting.value })
			.from(systemSetting)
			.where(eq(systemSetting.id, AUTH_BLOCKED_EMAIL_DOMAINS_SETTING_ID))
			.for("update");
		const current = parseBlockedEmailDomains(row?.value) ?? [
			...DEFAULT_AUTH_BLOCKED_EMAIL_DOMAINS,
		];
		const next = sanitizeBlockedEmailDomains(update(current));
		await tx
			.update(systemSetting)
			.set({ value: JSON.stringify(next), updatedAt: new Date() })
			.where(eq(systemSetting.id, AUTH_BLOCKED_EMAIL_DOMAINS_SETTING_ID));
		return next;
	});
}

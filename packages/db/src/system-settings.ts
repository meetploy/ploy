import { eq } from "drizzle-orm";

import {
	AUTH_BLOCKED_EMAIL_DOMAINS_SETTING_ID,
	DEFAULT_AUTH_BLOCKED_EMAIL_DOMAINS,
	parseBlockedEmailDomains,
	SANDBOX_MACHINE_TYPE_ORGANIZATIONS_SETTING_ID,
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
 * Rewrite the value of a setting, creating the row if there is none. The row is
 * locked for the read-modify-write so two admins editing at once cannot drop
 * each other's change.
 */
async function updateSettingList(
	id: string,
	initial: readonly string[],
	update: (stored: string | null) => string[],
): Promise<string[]> {
	return await db.transaction(async (tx) => {
		await tx
			.insert(systemSetting)
			.values({ id, enabled: true, value: JSON.stringify(initial) })
			.onConflictDoNothing({ target: systemSetting.id });
		const [row] = await tx
			.select({ value: systemSetting.value })
			.from(systemSetting)
			.where(eq(systemSetting.id, id))
			.for("update");
		const next = update(row?.value ?? null);
		await tx
			.update(systemSetting)
			.set({ value: JSON.stringify(next), updatedAt: new Date() })
			.where(eq(systemSetting.id, id));
		return next;
	});
}

/**
 * Replace the blocked registration domains with what `update` derives from the
 * current list. Returns the stored list.
 */
export async function updateAuthBlockedEmailDomains(
	update: (current: string[]) => string[],
): Promise<string[]> {
	return await updateSettingList(
		AUTH_BLOCKED_EMAIL_DOMAINS_SETTING_ID,
		DEFAULT_AUTH_BLOCKED_EMAIL_DOMAINS,
		(stored) =>
			sanitizeBlockedEmailDomains(
				update(
					parseBlockedEmailDomains(stored) ?? [
						...DEFAULT_AUTH_BLOCKED_EMAIL_DOMAINS,
					],
				),
			),
	);
}

/** The ids in a stored list; anything unreadable counts as an empty one. */
function parseOrganizationIds(value: string | null | undefined): string[] {
	try {
		const parsed: unknown = JSON.parse(value ?? "[]");
		return Array.isArray(parsed)
			? parsed.filter((id): id is string => typeof id === "string")
			: [];
	} catch {
		return [];
	}
}

/**
 * Ids of the organizations that may ask for a sandbox machine bigger than
 * `small`. Empty until a platform admin adds one.
 */
export async function getSandboxMachineTypeOrganizations(): Promise<string[]> {
	const row = await db.query.systemSetting.findFirst({
		where: { id: SANDBOX_MACHINE_TYPE_ORGANIZATIONS_SETTING_ID },
		columns: { enabled: true, value: true },
	});
	return row?.enabled ? parseOrganizationIds(row.value) : [];
}

/** Put one organization on that list or take it off. Returns the stored list. */
export async function setSandboxMachineTypeOrganization(
	organizationId: string,
	allowed: boolean,
): Promise<string[]> {
	return await updateSettingList(
		SANDBOX_MACHINE_TYPE_ORGANIZATIONS_SETTING_ID,
		[],
		(stored) => {
			const others = parseOrganizationIds(stored).filter(
				(id) => id !== organizationId,
			);
			return allowed ? [...others, organizationId] : others;
		},
	);
}

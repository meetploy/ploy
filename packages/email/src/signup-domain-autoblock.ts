import { notifyPlatformAdmins } from "@/suspension-notifications.js";

import {
	db,
	EmailMessageStatus,
	sql,
	tables,
	updateAuthBlockedEmailDomains,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";
import {
	emailAddressDomain,
	findBlockedEmailDomain,
	normalizeBlockedEmailDomain,
} from "@meetploy/shared";

/**
 * When a sign-up domain is added to the platform's blocked registration
 * domains automatically: enough different addresses on it bounced within the
 * window, and most of its email bounces.
 */
export const SIGNUP_DOMAIN_AUTOBLOCK = {
	windowDays: 30,
	minBouncedAddresses: 3,
	minBounceShare: 0.5,
} as const;

/**
 * Mailbox providers with real users that are never blocked automatically,
 * whatever their bounces: a mistyped address there says nothing about the
 * provider.
 */
export const NEVER_AUTOBLOCKED_DOMAINS: ReadonlySet<string> = new Set([
	"gmail.com",
	"googlemail.com",
	"outlook.com",
	"hotmail.com",
	"live.com",
	"msn.com",
	"yahoo.com",
	"ymail.com",
	"icloud.com",
	"me.com",
	"mac.com",
	"aol.com",
	"proton.me",
	"protonmail.com",
	"pm.me",
	"gmx.de",
	"gmx.net",
	"gmx.com",
	"web.de",
	"yandex.ru",
	"yandex.com",
	"mail.ru",
	"qq.com",
	"163.com",
	"126.com",
	"naver.com",
	"comcast.net",
	"verizon.net",
	"att.net",
	"zoho.com",
	"fastmail.com",
	"hey.com",
]);

export interface DomainBounceStats {
	/** Distinct addresses on the domain that permanently bounced. */
	bouncedAddresses: number;
	bounced: number;
	delivered: number;
}

/** Whether a domain's bounces are bad enough to block sign-ups from it. */
export function shouldAutoBlockSignupDomain(
	domain: string,
	stats: DomainBounceStats,
): boolean {
	if (NEVER_AUTOBLOCKED_DOMAINS.has(domain)) {
		return false;
	}
	if (stats.bouncedAddresses < SIGNUP_DOMAIN_AUTOBLOCK.minBouncedAddresses) {
		return false;
	}
	const judged = stats.bounced + stats.delivered;
	return (
		judged > 0 &&
		stats.bounced / judged >= SIGNUP_DOMAIN_AUTOBLOCK.minBounceShare
	);
}

/** Off unless `EMAIL_BOUNCE_DOMAIN_AUTOBLOCK` is `true`. */
export function isSignupDomainAutoblockEnabled(
	env: Record<string, string | undefined> = process.env,
): boolean {
	return env.EMAIL_BOUNCE_DOMAIN_AUTOBLOCK?.trim().toLowerCase() === "true";
}

async function domainBounceStats(domain: string): Promise<DomainBounceStats> {
	const since = new Date(
		Date.now() - SIGNUP_DOMAIN_AUTOBLOCK.windowDays * 24 * 60 * 60 * 1000,
	);
	const message = tables.emailMessage;
	const bounced = sql`${message.status} = ${EmailMessageStatus.BOUNCED}`;
	const [row] = await db
		.select({
			bouncedAddresses: sql<number>`count(distinct lower(${message.toAddress})) filter (where ${bounced})::int`,
			bounced: sql<number>`count(*) filter (where ${bounced})::int`,
			delivered: sql<number>`count(*) filter (where ${message.status} = ${EmailMessageStatus.DELIVERED})::int`,
		})
		.from(message)
		.where(
			sql`${message.createdAt} >= ${since} and lower(split_part(${message.toAddress}, '@', 2)) = ${domain}`,
		);
	return {
		bouncedAddresses: row?.bouncedAddresses ?? 0,
		bounced: row?.bounced ?? 0,
		delivered: row?.delivered ?? 0,
	};
}

/**
 * After auth emails permanently bounce, adds each recipient domain whose email
 * mostly bounces to the platform's blocked registration domains, and tells
 * Ploy's admins: an error log (forwarded to Slack) and an email. Throwaway
 * inbox services rotate through domains no list knows yet; their invented
 * addresses bounce and put the shared SES account at risk. Never throws.
 */
export async function autoBlockBouncingSignupDomains(
	organizationId: string,
	recipients: readonly string[],
): Promise<void> {
	if (!isSignupDomainAutoblockEnabled()) {
		return;
	}
	const domains = new Set(
		recipients.flatMap((recipient) => {
			const domain = emailAddressDomain(recipient);
			const normalized = domain ? normalizeBlockedEmailDomain(domain) : null;
			return normalized?.ok ? [normalized.domain] : [];
		}),
	);
	for (const domain of domains) {
		try {
			await autoBlockDomain(organizationId, domain);
		} catch (error) {
			logger.warn("Could not check a bouncing sign-up domain", {
				organizationId,
				domain,
				error,
			});
		}
	}
}

async function autoBlockDomain(
	organizationId: string,
	domain: string,
): Promise<void> {
	if (NEVER_AUTOBLOCKED_DOMAINS.has(domain)) {
		return;
	}
	const stats = await domainBounceStats(domain);
	if (!shouldAutoBlockSignupDomain(domain, stats)) {
		return;
	}
	let added = false;
	await updateAuthBlockedEmailDomains((current) => {
		if (findBlockedEmailDomain(`x@${domain}`, current)) {
			return current;
		}
		added = true;
		return [...current, domain];
	});
	if (!added) {
		return;
	}
	const summary = `${stats.bouncedAddresses} addresses bounced (${stats.bounced} bounced, ${stats.delivered} delivered in ${SIGNUP_DOMAIN_AUTOBLOCK.windowDays} days)`;
	logger.error("Blocked a sign-up email domain after repeated bounces", {
		organizationId,
		domain,
		...stats,
	});
	await notifyPlatformAdmins(
		organizationId,
		`Blocked sign-ups from ${domain}`,
		[
			`Ploy added ${domain} to the blocked registration domains because its email keeps bouncing: ${summary}. The latest bounce came from organization ${organizationId}.`,
			"Projects that block disposable emails now refuse sign-ups from it. Remove it under Admin -> Auth -> Blocked domains if it is a real provider.",
			`Review: ${new URL("/auth", process.env.ADMIN_URL ?? "https://admin.meetploy.com").toString()}`,
		].join("\n\n"),
	);
}

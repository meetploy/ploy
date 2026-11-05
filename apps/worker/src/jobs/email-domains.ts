import { db, EmailDomainKind, EmailDomainStatus } from "@meetploy/db";
import { refreshEmailDomain, republishPlatformDomain } from "@meetploy/email";
import { logger } from "@meetploy/logger";

const PENDING_WINDOW_MS = 72 * 60 * 60 * 1000;
const VERIFIED_RECHECK_MS = 6 * 60 * 60 * 1000;
const BATCH_SIZE = 50;

/**
 * Re-checks email domains with the provider: new domains until they verify
 * (or 72 hours pass), and verified ones every few hours so a removed DKIM
 * record is noticed and Auth falls back to the ploy.email domain. Custom
 * domains also get each DNS record re-checked, so the dashboard shows it.
 * Rechecked ploy.email domains get their records published again, which adds
 * records introduced after they were created (the inbound MX) and is a no-op
 * otherwise.
 */
export async function processEmailDomainsJob(): Promise<void> {
	const now = Date.now();
	const pending = await db.query.emailDomain.findMany({
		where: {
			status: EmailDomainStatus.PENDING,
			createdAt: { gte: new Date(now - PENDING_WINDOW_MS) },
		},
		orderBy: { lastCheckedAt: "asc" },
		limit: BATCH_SIZE,
	});
	const stale = await db.query.emailDomain.findMany({
		where: {
			status: EmailDomainStatus.VERIFIED,
			OR: [
				{ lastCheckedAt: { isNull: true } },
				{ lastCheckedAt: { lt: new Date(now - VERIFIED_RECHECK_MS) } },
			],
		},
		orderBy: { lastCheckedAt: "asc" },
		limit: BATCH_SIZE,
	});

	for (const row of [...pending, ...stale]) {
		const refreshed = await refreshEmailDomain(row);
		if (refreshed.kind !== EmailDomainKind.PLATFORM) {
			continue;
		}
		try {
			await republishPlatformDomain(refreshed);
		} catch (error) {
			logger.warn("Could not republish ploy.email records", {
				domain: refreshed.domain,
				err: error instanceof Error ? error : new Error(String(error)),
			});
		}
	}
}

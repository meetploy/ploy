import { db } from "@meetploy/db";

import {
	cookieDomainCandidates,
	cookieDomainError,
	cookieDomainShapeError,
	platformCookieDomains,
} from "./auth/cookie-domain.js";

/**
 * Why a project may not share its Ploy Auth session cookie across `domain`,
 * or null when it may. Checked when the setting is saved and again on every
 * auth request, so a domain that is removed, unverified or overlaps a verified
 * domain of another organization stops being used.
 */
export async function projectCookieDomainError(input: {
	domain: string;
	projectId: string;
	organizationId: string;
}): Promise<string | null> {
	const platformDomains = platformCookieDomains();
	const shapeError = cookieDomainShapeError(input.domain, platformDomains);
	if (shapeError) {
		return shapeError;
	}
	const rows = await db.query.customDomain.findMany({
		where: {
			OR: [{ domain: input.domain }, { domain: { like: `%.${input.domain}` } }],
		},
		columns: {
			domain: true,
			verified: true,
			redirectTo: true,
			projectId: true,
		},
		with: { project: { columns: { organizationId: true } } },
	});
	return cookieDomainError({
		...input,
		platformDomains,
		covered: rows.map((row) => ({
			domain: row.domain,
			verified: row.verified,
			serving: row.redirectTo === null,
			projectId: row.projectId,
			organizationId: row.project?.organizationId ?? null,
		})),
	});
}

/** Cookie domains each project could choose, keyed by project ID. */
export async function projectCookieDomainOptions(
	projectIds: string[],
): Promise<Map<string, string[]>> {
	const rows =
		projectIds.length === 0
			? []
			: await db.query.customDomain.findMany({
					where: {
						projectId: { in: projectIds },
						verified: true,
						redirectTo: { isNull: true },
					},
					columns: { projectId: true, domain: true },
				});
	const platformDomains = platformCookieDomains();
	return new Map(
		projectIds.map((projectId) => [
			projectId,
			cookieDomainCandidates(
				rows.filter((row) => row.projectId === projectId).map((r) => r.domain),
				platformDomains,
			),
		]),
	);
}

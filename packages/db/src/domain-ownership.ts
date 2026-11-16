import { domainAndParents } from "@meetploy/shared";

import { db } from "./db.js";

type OrganizationDomainRow = Awaited<
	ReturnType<typeof db.query.organizationDomain.findFirst>
>;

/**
 * An organization domain owned by a different organization that is the same
 * name as `domain`, one of its parents, or one of its subdomains. Zones never
 * nest across organizations: a nested zone would answer for (and route) names
 * inside a zone its organization does not control.
 */
export async function findForeignOrganizationDomain(
	domain: string,
	organizationId: string,
	options: { excludeDomainId?: string } = {},
): Promise<NonNullable<OrganizationDomainRow> | null> {
	const normalized = domain.toLowerCase();
	const exclude = options.excludeDomainId
		? { id: { ne: options.excludeDomainId } }
		: {};

	const [ancestor, descendant] = await Promise.all([
		db.query.organizationDomain.findFirst({
			where: {
				domain: { in: domainAndParents(normalized) },
				organizationId: { ne: organizationId },
				...exclude,
			},
		}),
		db.query.organizationDomain.findFirst({
			where: {
				domain: { like: `%.${normalized}` },
				organizationId: { ne: organizationId },
				...exclude,
			},
		}),
	]);

	return ancestor ?? descendant ?? null;
}

/**
 * An organization domain owned by a different organization that contains
 * `hostname` (the hostname itself or one of its parents).
 */
export async function findForeignOrganizationDomainForHostname(
	hostname: string,
	organizationId: string,
): Promise<NonNullable<OrganizationDomainRow> | null> {
	return (
		(await db.query.organizationDomain.findFirst({
			where: {
				domain: { in: domainAndParents(hostname) },
				organizationId: { ne: organizationId },
			},
		})) ?? null
	);
}

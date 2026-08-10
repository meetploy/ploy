import { fetchServerData } from "@/lib/server-api";

import { canManageOrganization } from "@meetploy/shared";

import { DomainsClient, type DomainsResponse } from "./domains-client";

import type { Organization } from "@/lib/types";

interface Props {
	params: Promise<{ orgId: string }>;
}

interface OrganizationsData {
	organizations: Organization[];
}

export default async function DomainsPage({ params }: Props) {
	const { orgId } = await params;

	const [initialDomainsData, organizationsData] = await Promise.all([
		fetchServerData<DomainsResponse>("GET", "/orgs/{orgId}/domains", {
			params: { path: { orgId } },
		}),
		fetchServerData<OrganizationsData>("GET", "/orgs"),
	]);

	const currentOrganization = organizationsData?.organizations.find(
		(o) => o.id === orgId,
	);

	// Only owners and admins can move domains, and only to orgs they can manage
	const moveTargetOrganizations =
		currentOrganization && canManageOrganization(currentOrganization.userRole)
			? (organizationsData?.organizations.filter(
					(o) => o.id !== orgId && canManageOrganization(o.userRole),
				) ?? [])
			: [];

	return (
		<DomainsClient
			orgId={orgId}
			initialDomainsData={initialDomainsData}
			moveTargetOrganizations={moveTargetOrganizations}
		/>
	);
}

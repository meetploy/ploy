import { fetchServerData } from "@/lib/server-api";

import { DomainsClient, type DomainsResponse } from "./domains-client";

interface Props {
	params: Promise<{ orgId: string }>;
}

export default async function DomainsPage({ params }: Props) {
	const { orgId } = await params;

	const initialDomainsData = await fetchServerData<DomainsResponse>(
		"GET",
		"/orgs/{orgId}/domains",
		{ params: { path: { orgId } } },
	);

	return (
		<DomainsClient orgId={orgId} initialDomainsData={initialDomainsData} />
	);
}
